/**
 * PiAdapter & piPlatform integration tests using a real Node fake Pi JSONL RPC child process.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/piAdapter.test.ts
 */
import * as assert from 'node:assert/strict'
import { withinMcpCallerScope } from '../delegateContext.js'
import { SystemHelpRelay } from '../systemHelpRelay.js'
import { getEngineCapabilities } from '../engine/engineAdapter.js'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type {
  EngineEvent,
  EngineExternalBillingEvent,
  SessionStreamEvent,
} from '../engine/engineEvents.js'
import { _internals } from '../engine/piAdapter.js'
import {
  hasPiGoogleUltraAuth,
  piAuthJsonPath,
  piRoot,
  projectPiPlatform,
  resolvePiCliBin,
} from '../session/piPlatform.js'
import { PI_AUTH_MISSING_MESSAGE, piSessionHash, shouldForkPiSessionForCwd } from '../engine/piPlatform.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { probeResumeArtifact, probeResumeArtifactForCapsule } from '../engine/resumeArtifacts.js'
import { PiAdapter, SessionManager, type AgentSession } from '../sessionManager.js'
import {
  setV3MasterSinkSingleton,
  type V3MasterSink,
  type V3MasterSinkPayload,
} from '../v3MasterSink.js'

function makeFakePiScript(): string {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

const args = process.argv.slice(2);
const logFile = process.env.FAKE_PI_LOG_FILE || '';
const mode = process.env.FAKE_PI_MODE || 'normal';
const sessionId = process.env.FAKE_PI_SESSION_ID || 'pi-sess-12345678';

function record(entry) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
}

function send(obj, eol = '\\n') {
  process.stdout.write(JSON.stringify(obj) + eol);
}

record({ event: 'spawn', args, agentDir: process.env.PI_CODING_AGENT_DIR || null });

if (mode === 'cross-cwd-abort' && args.includes('--session') && !args.includes('--fork')) {
  process.stderr.write(
    'Session found in different project: /old/unbound/session-dir\\nFork this session into current directory? [y/N] Aborted.\\n',
  );
  process.exit(0);
}

const decoder = new StringDecoder('utf8');
let buf = '';
let activeTimer = null;

function handleCommand(cmd) {
  record({ event: 'cmd', cmd });
  const id = cmd.id;
  if (cmd.type === 'get_state') {
    const respond = () => {
      send({
        id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId,
          sessionFile: '/tmp/fake-session.jsonl',
          isStreaming: false,
        },
      });
    };
    if (mode === 'slow-init') {
      setTimeout(respond, 120);
      return;
    }
    respond();
    return;
  }

  if (cmd.type === 'compact') {
    send({
      id,
      type: 'response',
      command: 'compact',
      success: true,
      data: {
        summary: 'Compacted Pi conversation handoff summary.',
        firstKeptEntryId: 'e-42',
        tokensBefore: 120000,
        estimatedTokensAfter: 18000,
      },
    });
    return;
  }

  if (cmd.type === 'abort') {
    if (mode === 'mid-stream-stall-unresponsive-abort') {
      // Simulate a hung half-open SSE reader that ignores RPC abort
      return;
    }
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    send({ id, type: 'response', command: 'abort', success: true });
    if (mode === 'tool-abort') {
      send({
        type: 'tool_execution_end',
        toolCallId: 'call_bash_abort_1',
        toolName: 'bash',
        isError: true,
        durationMs: 1483,
        result: { content: [{ type: 'text', text: '=== check video upscale options ===\\n\\n\\nCommand aborted' }] },
      });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'error',
          reason: 'aborted',
          error: {
            role: 'assistant',
            content: [],
            stopReason: 'aborted',
            errorMessage: 'This operation was aborted',
          },
        },
      });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
          errorMessage: 'This operation was aborted',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        },
      });
      send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'aborted' }, toolResults: [] });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: true });
      return;
    }
    send({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'error',
        reason: 'aborted',
        error: {
          role: 'assistant',
          content: [{ type: 'text', text: 'partial' }],
          stopReason: 'aborted',
          errorMessage: 'This operation was aborted',
        },
      },
    });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial' }],
        stopReason: 'aborted',
        errorMessage: 'This operation was aborted',
        usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { total: 0 } },
      },
    });
    send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'aborted' }, toolResults: [] });
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: true });
    return;
  }

  if (cmd.type === 'prompt') {
    send({
      id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    });

    if (mode === 'tool-abort') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_bash_abort_1', name: 'bash', arguments: { command: 'sleep 30' } },
          ],
          stopReason: 'toolUse',
          usage: { input: 190341, output: 1723, cacheRead: 0, cacheWrite: 0, totalTokens: 192064, cost: { total: 0 } },
        },
      });
      send({
        type: 'tool_execution_start',
        toolCallId: 'call_bash_abort_1',
        toolName: 'bash',
        args: { command: 'sleep 30' },
      });
      activeTimer = setTimeout(() => {
        send({ type: 'agent_settled', aborted: false });
      }, 10000);
      return;
    }

    if (mode === 'slow-abort') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55, cost: { total: 0 } },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'partial' },
      });
      activeTimer = setTimeout(() => {
        send({ type: 'agent_settled', aborted: false });
      }, 10000);
      return;
    }

    if (mode === 'unicode-separators') {
      const payloadText = 'lineA\\u2028lineB\\u2029lineC';
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      // Write raw unescaped UTF-8 U+2028 and U+2029 inside the JSON string + CRLF line ending!
      const rawLine = '{"type":"message_update","usage":{"input":12,"output":8,"cacheRead":0,"cacheWrite":0,"totalTokens":20,"cost":{"total":0}},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"' + payloadText + '"}}';
      // Split across chunks right in the middle of the U+2028 UTF-8 sequence (E2 80 A8)
      const bytes = Buffer.from(rawLine + '\\r\\n', 'utf8');
      const splitAt = bytes.indexOf(0xe2) + 1;
      process.stdout.write(bytes.subarray(0, splitAt));
      setTimeout(() => {
        process.stdout.write(bytes.subarray(splitAt));
        send({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: payloadText }],
            stopReason: 'stop',
            usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
          },
        }, '\\r\\n');
        send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });
        send({ type: 'agent_end', messages: [], willRetry: false });
        send({ type: 'agent_settled', aborted: false });
      }, 15);
      return;
    }

    if (mode === 'assistant-error') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: process.env.FAKE_PI_ERROR_MESSAGE || 'upstream quota rate_limit 429 exceeded',
          usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.02 } },
        },
      });
      send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'error' }, toolResults: [] });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
      return;
    }

    if (mode === 'auto-retry-recovered') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'gemini-4-neon is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.',
          usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } },
        },
      });
      send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5 });
      send({ type: 'auto_retry_end', success: true });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 20, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 32, cost: { total: 0.01 } },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Recovered full answer!' },
      });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Recovered full answer!' }],
          stopReason: 'stop',
          usage: { input: 20, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 32, cost: { total: 0.01 } },
        },
      });
      send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
      return;
    }

    if (mode === 'mid-stream-stall' || mode === 'mid-stream-stall-unresponsive-abort') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 105, cost: { total: 0 } },
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_stalled', toolName: 'bash' },
      });
      send({
        type: 'message_update',
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { total: 0 } },
        assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"command":"mkdir -p /tmp/x"}' },
      });
      // Half-open SSE hang: never emits toolcall_end / message_end / tool_execution_start
      activeTimer = setTimeout(() => {
        send({ type: 'agent_settled', aborted: false });
      }, 30000);
      return;
    }

    if (mode === 'slow-tool-exec') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { total: 0 } },
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_slow', toolName: 'bash' },
      });
      send({
        type: 'message_update',
        usage: { input: 100, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 115, cost: { total: 0 } },
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { type: 'toolCall', id: 'call_slow', name: 'bash', arguments: { command: 'sleep 1' } },
        },
      });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_slow', name: 'bash', arguments: { command: 'sleep 1' } }],
          stopReason: 'toolUse',
          usage: { input: 100, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 115, cost: { total: 0 } },
        },
      });
      send({ type: 'tool_execution_start', toolCallId: 'call_slow', toolName: 'bash', args: { command: 'sleep 1' } });
      activeTimer = setTimeout(() => {
        send({
          type: 'tool_execution_end',
          toolCallId: 'call_slow',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'ok' }], details: { exitCode: 0 } },
          isError: false,
          durationMs: 220,
        });
        send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'toolUse' }, toolResults: [] });
        send({ type: 'turn_start' });
        send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
        send({
          type: 'message_update',
          usage: { input: 120, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 130, cost: { total: 0 } },
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Tool done!' },
        });
        send({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Tool done!' }],
            stopReason: 'stop',
            usage: { input: 120, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 130, cost: { total: 0 } },
          },
        });
        send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });
        send({ type: 'agent_end', messages: [], willRetry: false });
        send({ type: 'agent_settled', aborted: false });
      }, 220);
      return;
    }

    if (mode === 'auto-retry-failed-no-final-error') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'transient 503 overload',
          usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } },
        },
      });
      send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 1, delayMs: 5 });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({ type: 'auto_retry_end', success: false, attempt: 1 });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
      return;
    }

    if (mode === 'auto-retry-after-partial-tool') {
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { total: 0 } },
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call_orphan', toolName: 'bash' },
      });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'gemini-4-neon is currently experiencing high demand, spikes in demand are usually temporary.',
          usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, cost: { total: 0 } },
        },
      });
      send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 5 });
      send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      send({
        type: 'message_update',
        usage: { input: 25, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 37, cost: { total: 0 } },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Clean retry answer!' },
      });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Clean retry answer!' }],
          stopReason: 'stop',
          usage: { input: 25, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 37, cost: { total: 0 } },
        },
      });
      send({ type: 'auto_retry_end', success: true, attempt: 1 });
      send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
      return;
    }

    // Default 'normal' mode: full streaming thinking + toolcall + tool execution + final text + usage
    send({ type: 'agent_start' });
    send({ type: 'turn_start' });
    send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
    send({
      type: 'message_update',
      usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, totalTokens: 135, cost: { total: 0 } },
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 15, cacheRead: 20, cacheWrite: 5, totalTokens: 140, cost: { total: 0 } },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Plan: ' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 20, cacheRead: 20, cacheWrite: 5, totalTokens: 145, cost: { total: 0 } },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'inspect files' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 20, cacheRead: 20, cacheWrite: 5, totalTokens: 145, cost: { total: 0 } },
      assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'Plan: inspect files' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 25, cacheRead: 20, cacheWrite: 5, totalTokens: 150, cost: { total: 0 } },
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call_1', toolName: 'bash' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 30, cacheRead: 20, cacheWrite: 5, totalTokens: 155, cost: { total: 0 } },
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"command":' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 35, cacheRead: 20, cacheWrite: 5, totalTokens: 160, cost: { total: 0 } },
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '"echo hi"}' },
    });
    send({
      type: 'message_update',
      usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 5, totalTokens: 165, cost: { total: 0 } },
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'echo hi' } },
      },
    });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Plan: inspect files' },
          { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'echo hi' } },
        ],
        stopReason: 'toolUse',
        usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 5, totalTokens: 165, cost: { total: 0 } },
      },
    });
    send({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'echo hi' } });
    send({
      type: 'tool_execution_update',
      toolCallId: 'call_1',
      toolName: 'bash',
      args: { command: 'echo hi' },
      partialResult: { content: [{ type: 'text', text: 'hi' }], details: {} },
    });
    send({
      type: 'tool_execution_end',
      toolCallId: 'call_1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi\\n' }], details: { exitCode: 0 } },
      isError: false,
      durationMs: 42,
    });
    send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'toolUse' }, toolResults: [] });

    // Second assistant message after tool execution
    send({ type: 'turn_start' });
    send({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
    send({
      type: 'message_update',
      usage: { input: 150, output: 10, cacheRead: 80, cacheWrite: 0, totalTokens: 240, cost: { total: 0 } },
      assistantMessageEvent: { type: 'text_start', contentIndex: 0 },
    });
    send({
      type: 'message_update',
      usage: { input: 150, output: 20, cacheRead: 80, cacheWrite: 0, totalTokens: 250, cost: { total: 0 } },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello ' },
    });
    send({
      type: 'message_update',
      usage: { input: 150, output: 30, cacheRead: 80, cacheWrite: 0, totalTokens: 260, cost: { total: 0 } },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'from Pi!' },
    });
    send({
      type: 'message_update',
      usage: { input: 150, output: 30, cacheRead: 80, cacheWrite: 0, totalTokens: 260, cost: { total: 0 } },
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Hello from Pi!' },
    });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello from Pi!' }],
        stopReason: 'stop',
        usage: { input: 150, output: 30, cacheRead: 80, cacheWrite: 0, totalTokens: 260, cost: { total: 0 } },
      },
    });
    send({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' }, toolResults: [] });
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
  }
}

process.stdin.on('data', (chunk) => {
  buf += decoder.write(chunk);
  for (;;) {
    const idx = buf.indexOf('\\n');
    if (idx === -1) break;
    let line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.endsWith('\\r')) line = line.slice(0, -1);
    if (!line) continue;
    try {
      handleCommand(JSON.parse(line));
    } catch (err) {
      send({ type: 'response', command: 'parse', success: false, error: String(err) });
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
`
}

interface TestHarness {
  sandbox: string
  homeDir: string
  fakeBin: string
  logFile: string
  cleanup: () => void
  readLogs: () => Array<Record<string, unknown>>
  makeAdapter: (overrides?: Partial<EngineCreateOpts>) => PiAdapter
}

function createHarness(envOverrides: Record<string, string | undefined> = {}): TestHarness {
  const sandbox = mkdtempSync(join(tmpdir(), 'oc-pi-adapter-test-'))
  const homeDir = join(sandbox, 'oc-home')
  const workDir = join(sandbox, 'workspace')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const fakeBin = join(sandbox, 'fake-pi.cjs')
  const logFile = join(sandbox, 'fake-pi.log.jsonl')
  writeFileSync(fakeBin, makeFakePiScript(), { encoding: 'utf8', mode: 0o755 })
  chmodSync(fakeBin, 0o755)

  const envKeys = [
    'OPENCLAUDE_HOME',
    'OC_PI_CLI_BIN',
    'FAKE_PI_LOG_FILE',
    'FAKE_PI_MODE',
    'FAKE_PI_SESSION_ID',
    'OC_PI_ABORT_GRACE_MS',
    'OC_PI_STREAM_STALL_TIMEOUT_MS',
    'OC_PI_FIRST_CHUNK_TIMEOUT_MS',
  ]
  const prevEnv = new Map<string, string | undefined>()
  for (const key of envKeys) {
    prevEnv.set(key, process.env[key])
  }

  process.env.OPENCLAUDE_HOME = homeDir
  process.env.OC_PI_CLI_BIN = fakeBin
  process.env.FAKE_PI_LOG_FILE = logFile
  Reflect.deleteProperty(process.env, 'FAKE_PI_MODE')
  Reflect.deleteProperty(process.env, 'FAKE_PI_SESSION_ID')
  let skipAuthPrecheck = true
  for (const [k, v] of Object.entries(envOverrides)) {
    if (k === 'OC_PI_SKIP_AUTH_PRECHECK') {
      skipAuthPrecheck = v === '1'
      continue
    }
    if (v === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = v
  }

  const makeAdapter = (overrides: Partial<EngineCreateOpts> = {}): PiAdapter =>
    new PiAdapter(
      {
        sessionKey: 'agent:main:webchat:dm:pi-test-1',
        agentId: 'main',
        agentBaseDir: workDir,
        model: 'pi-gemini-4-neon',
        effortLevel: 'high',
        config: {
          version: 1,
          gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
          auth: { mode: 'subscription', claudeCodePath: '' },
          sessions: { dbPath: '' },
          defaults: { model: 'pi-gemini-4-neon' },
        } as unknown as OpenClaudeConfig,
        ...overrides,
      } as EngineCreateOpts,
      { skipAuthPrecheck },
    )

  return {
    sandbox,
    homeDir,
    fakeBin,
    logFile,
    makeAdapter,
    readLogs: () => {
      if (!existsSync(logFile)) return []
      return readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    },
    cleanup: () => {
      for (const [key, val] of prevEnv) {
        if (val === undefined) Reflect.deleteProperty(process.env, key)
        else process.env[key] = val
      }
      rmSync(sandbox, { recursive: true, force: true })
    },
  }
}

describe('PiAdapter & piPlatform', () => {
  it('1. streams thinking, tool_input_delta, tool_execution, text, usage, session_id and external_billing', async () => {
    const h = createHarness()
    const adapter = h.makeAdapter()
    const events: EngineEvent[] = []
    const sessionIds: string[] = []
    const spawns: Array<{ resumed?: boolean }> = []
    const progressPhases: string[] = []
    const externalBillings: EngineExternalBillingEvent[] = []

    adapter.on('session_id', (id: string) => sessionIds.push(id))
    adapter.on('spawn', (info: { resumed?: boolean }) => spawns.push(info))
    adapter.on('model_progress', (phase: string) => progressPhases.push(phase))
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      const totals = { totalCostUSD: 0, turns: 0 }
      const toolMap = new Map<string, string>()
      const reqId = 'a'.repeat(32)
      const turn = adapter.submitTurn({
        input: 'Run echo hi and greet me',
        traceId: 'pi-timing',
        timingDispatch: { dispatchId: 'pi-trace-dispatch', attemptNo: 2 },
        engineAttempt: 3,
        requestId: reqId,
        assistantMessageId: 'asst-1',
        thinkingMessageId: 'think-1',
        onEvent: (e) => events.push(e),
        sessionTotals: totals,
        toolUseIdToName: toolMap,
      })

      await turn.submitted
      const summary = await turn.summary

      assert.equal(adapter.capabilities, getEngineCapabilities('pi'))
      assert.ok(Object.isFrozen(adapter.capabilities))
      assert.ok(summary, 'summary should resolve')
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Hello from Pi!')
      assert.equal(summary.thinkingText, 'Plan: inspect files')
      assert.equal(summary.tools.length, 1)
      assert.equal(summary.tools[0]?.toolUseId, 'call_1')
      assert.equal(summary.tools[0]?.toolName, 'bash')
      assert.deepEqual(summary.tools[0]?.inputJson, { command: 'echo hi' })
      assert.equal(summary.tools[0]?.output, 'hi\n')
      assert.equal(summary.tools[0]?.isError, false)
      assert.equal(summary.tools[0]?.durationMs, 42)
      assert.equal(summary.tools[0]?.completed, true)

      // Cumulative usage across message 1 (100+40+20+5=165) + message 2 (150+30+80+0=260)
      assert.equal(summary.usage.inputTokens, 250)
      assert.equal(summary.usage.outputTokens, 70)
      assert.equal(summary.usage.cacheReadTokens, 100)
      assert.equal(summary.usage.cacheCreationTokens, 5)
      assert.equal(summary.usage.totalTokens, 425)

      assert.deepEqual(sessionIds, ['pi-sess-12345678'])
      assert.equal(adapter.nativeSessionId, 'pi-sess-12345678')
      assert.deepEqual(spawns, [{ resumed: false }])
      assert.ok(progressPhases.includes('thinking_start'))
      assert.ok(progressPhases.includes('call_start'))

      // Verify streaming tool_input_delta frames had exact offsets
      const partialToolBlocks = events
        .filter((e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block')
        .map((e) => e.block)
        .filter(
          (b): b is Extract<typeof b, { kind: 'tool_use' }> =>
            b.kind === 'tool_use' && b.partial === true && typeof b.partialJsonDelta === 'string',
        )
      assert.equal(partialToolBlocks.length, 2)
      assert.equal(partialToolBlocks[0]?.partialJsonDelta, '{"command":')
      assert.equal(partialToolBlocks[0]?.partialJsonOffset, 0)
      assert.equal(partialToolBlocks[1]?.partialJsonDelta, '"echo hi"}')
      assert.equal(partialToolBlocks[1]?.partialJsonOffset, '{"command":'.length)

      // Verify call_usage events emitted
      const callUsages = events.filter((e) => e.kind === 'call_usage')
      assert.ok(callUsages.length >= 2, 'should emit call_usage per model call')

      // Verify external_billing observation
      assert.equal(externalBillings.length, 1)
      assert.equal(externalBillings[0]?.engine, 'pi')
      assert.equal(externalBillings[0]?.requestId, reqId)
      assert.equal(externalBillings[0]?.status, 'success')
      assert.deepEqual(externalBillings[0]?.usage, {
        input_tokens: 250,
        output_tokens: 70,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 5,
      })

      // Verify CLI spawn args
      const logs = h.readLogs()
      const spawnRec = logs.find((l) => l.event === 'spawn') as { args: string[] } | undefined
      assert.ok(spawnRec)
      assert.ok(spawnRec.args.includes('--mode'))
      assert.ok(spawnRec.args.includes('rpc'))
      assert.ok(spawnRec.args.includes('--provider'))
      assert.ok(spawnRec.args.includes('google-ai-ultra'))
      assert.ok(spawnRec.args.includes('--model'))
      assert.ok(spawnRec.args.includes('gemini-4-neon'))
      assert.ok(spawnRec.args.includes('--thinking'))
      assert.ok(spawnRec.args.includes('high'))
      assert.ok(spawnRec.args.includes('--no-context-files'))
      assert.ok(spawnRec.args.includes('--append-system-prompt'))
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('2. passes multimodal images natively in the RPC prompt command', async () => {
    const h = createHarness()
    const adapter = h.makeAdapter()
    try {
      const turn = adapter.submitTurn({
        input: [
          { type: 'text', text: 'Describe these two images.' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
          },
          {
            type: 'image',
            mimeType: 'image/jpeg',
            data: '/9j/4AAQSkZJRg==',
          },
        ],
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })

      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)

      const logs = h.readLogs()
      const promptLog = logs.find(
        (l) => l.event === 'cmd' && (l.cmd as Record<string, unknown>)?.type === 'prompt',
      ) as
        | {
            cmd: {
              message: string
              images: Array<{ type: string; data: string; mimeType: string }>
            }
          }
        | undefined
      assert.ok(promptLog, 'fake Pi must have received a prompt command')
      assert.equal(promptLog.cmd.message, 'Describe these two images.')
      assert.deepEqual(promptLog.cmd.images, [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'image', data: '/9j/4AAQSkZJRg==', mimeType: 'image/jpeg' },
      ])
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('3. compactForHandoff() sends RPC compact and returns NativeModelHandoffArtifact', async () => {
    const h = createHarness()
    const adapter = h.makeAdapter()
    try {
      const turn = adapter.submitTurn({
        input: 'Establish session first',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      await turn.summary

      const before = Date.now()
      const handoff = await adapter.compactForHandoff()
      assert.equal(handoff.source, 'pi')
      assert.equal(handoff.summaryText, 'Compacted Pi conversation handoff summary.')
      assert.ok(handoff.compactStartedAt >= before)

      const logs = h.readLogs()
      const compactLog = logs.find(
        (l) => l.event === 'cmd' && (l.cmd as Record<string, unknown>)?.type === 'compact',
      )
      assert.ok(compactLog, 'compact RPC command should be sent')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('4. interrupt() sends RPC abort and settles gracefully', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'slow-abort', OC_PI_ABORT_GRACE_MS: '2000' })
    const adapter = h.makeAdapter()
    const externalBillings: EngineExternalBillingEvent[] = []
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      let sawPartial = false
      let resolvePartial!: () => void
      const partialReady = new Promise<void>((resolve) => {
        resolvePartial = resolve
      })

      const reqId = 'b'.repeat(32)
      const turn = adapter.submitTurn({
        input: 'Slow task',
        requestId: reqId,
        onEvent: (e) => {
          if (e.kind === 'block' && e.block.kind === 'text' && !sawPartial) {
            sawPartial = true
            resolvePartial()
          }
        },
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })

      await turn.submitted
      await partialReady
      assert.equal(adapter.interrupt('user'), true)

      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.stopReason, 'interrupted')
      assert.equal(summary.errorDetail, 'Pi turn cancelled')
      assert.equal(adapter.isUserCancellationResult(summary), true)
      assert.equal(summary.assistantText, 'partial')
      assert.equal(externalBillings.length, 1)
      assert.equal(externalBillings[0]?.terminalCode, 'USER_CANCELLED')

      const logs = h.readLogs()
      const abortLog = logs.find(
        (l) => l.event === 'cmd' && (l.cmd as Record<string, unknown>)?.type === 'abort',
      )
      assert.ok(abortLog, 'abort RPC command should be written to stdin')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('5. fails fast with clear auth guidance when auth.json is missing google-ai-ultra', async () => {
    const h = createHarness({ OC_PI_SKIP_AUTH_PRECHECK: undefined })
    const adapter = h.makeAdapter()
    const events: EngineEvent[] = []
    const externalBillings: EngineExternalBillingEvent[] = []
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      const reqId = 'c'.repeat(32)
      const turn = adapter.submitTurn({
        input: 'Hello without auth',
        requestId: reqId,
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })

      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.errorKind, 'auth')
      assert.equal(summary.errorClass, 'auth_error')
      assert.equal(summary.errorDetail, PI_AUTH_MISSING_MESSAGE)
      assert.equal(h.readLogs().length, 0, 'CLI must NOT be spawned when auth precheck fails')
      assert.equal(externalBillings.length, 1)
      assert.equal(externalBillings[0]?.status, 'unavailable')
      assert.equal(externalBillings[0]?.terminalCode, 'AUTH_UNAVAILABLE')

      // Now write valid auth.json and verify precheck passes
      const root = piRoot(h.homeDir)
      writeFileSync(
        piAuthJsonPath(root),
        JSON.stringify({ 'google-ai-ultra': { type: 'oauth', access: 'fake-access-token' } }),
        { mode: 0o600 },
      )
      assert.equal(hasPiGoogleUltraAuth(root), true)

      const turn2 = adapter.submitTurn({
        input: 'Hello with auth',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn2.submitted
      const summary2 = await turn2.summary
      assert.ok(summary2)
      assert.equal(summary2.isError, false)
      assert.equal(summary2.assistantText, 'Hello from Pi!')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('6. does not split JSONL records on U+2028/U+2029 inside JSON strings and handles split UTF-8 chunks + CRLF', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'unicode-separators' })
    const adapter = h.makeAdapter()
    const parseErrors: unknown[] = []
    adapter.on('parse_error', (err) => parseErrors.push(err))

    try {
      const turn = adapter.submitTurn({
        input: 'Return unicode line/paragraph separators',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })

      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(parseErrors.length, 0, 'must never emit parse_error for U+2028/U+2029')
      assert.equal(summary.assistantText, 'lineA\u2028lineB\u2029lineC')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('7. surfaces assistant message stopReason=error with errorMessage and classifies quota errors', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'assistant-error' })
    const adapter = h.makeAdapter()
    const externalBillings: EngineExternalBillingEvent[] = []
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      const reqId = 'd'.repeat(32)
      const turn = adapter.submitTurn({
        input: 'Trigger error',
        requestId: reqId,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.match(summary.errorDetail ?? '', /429/)
      assert.equal(externalBillings[0]?.status, 'unavailable')
      assert.equal(externalBillings[0]?.terminalCode, 'QUOTA_UNAVAILABLE')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('8. piPlatform projects launchAgentDir, auth symlink, mcp.json, system-prompt.md and resumeArtifacts probes session files', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'oc-pi-platform-test-'))
    try {
      assert.equal(resolvePiCliBin({ OC_PI_CLI_BIN: '/custom/pi' }, sandbox), '/custom/pi')

      const proj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:proj-1',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: 'test-token',
        delegationDepth: 0,
        platformContext: 'Custom platform section',
        openClaudeHome: sandbox,
      })

      assert.equal(proj.hasAuth, false)
      assert.ok(existsSync(proj.sessionDir))
      assert.ok(existsSync(proj.launchAgentDir))
      assert.ok(existsSync(proj.systemPromptPath))
      assert.match(readFileSync(proj.systemPromptPath, 'utf8'), /Custom platform section/)
      const mcpJson = JSON.parse(readFileSync(join(proj.launchAgentDir, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, { timeout?: number }>
      }
      assert.ok(mcpJson.mcpServers)
      if (mcpJson.mcpServers['openclaude-memory']) {
        assert.equal(mcpJson.mcpServers['openclaude-memory'].timeout, 3600)
      }

      const modelsJson = JSON.parse(readFileSync(join(proj.launchAgentDir, 'models.json'), 'utf8')) as {
        providers: Record<string, { modelOverrides: Record<string, { contextWindow: number }> }>
      }
      assert.equal(modelsJson.providers['google-ai-ultra']?.modelOverrides['gemini-4-neon']?.contextWindow, 500_000)
      assert.equal(modelsJson.providers['google-ai-ultra']?.modelOverrides['gemini-4-carbon']?.contextWindow, 500_000)
      assert.equal(modelsJson.providers['google-ai-ultra']?.modelOverrides['gemini-4-hydrogen']?.contextWindow, 500_000)
      assert.equal(modelsJson.providers['google-ai-ultra']?.modelOverrides['gemini-3.5-flash-lite']?.contextWindow, 500_000)

      // Create a Pi session JSONL file and verify resumeArtifacts locates it
      const sessFile = join(proj.sessionDir, '2026-12-10T18-00-00-000Z_pi-sess-abc.jsonl')
      writeFileSync(sessFile, '{"type":"session","id":"pi-sess-abc"}\n', 'utf8')
      const probe = probeResumeArtifact('pi', 'pi-sess-abc', { openclaudeHome: sandbox })
      assert.equal(probe.exists, true)
      assert.equal(probe.path, sessFile)
      assert.equal(
        probeResumeArtifactForCapsule('pi', 'pi-sess-abc', { openclaudeHome: sandbox }),
        'present',
      )
      assert.equal(
        probeResumeArtifactForCapsule('pi', 'pi-sess-missing', { openclaudeHome: sandbox }),
        'missing',
      )

      proj.cleanup()
      assert.equal(existsSync(proj.launchAgentDir), false)
      assert.equal(existsSync(sessFile), true, 'cleanup must never delete persistent sessions')
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('9. preheat boots warm process without prompt, defers session_id until turn 1, and turn 1 reuses same process (0 respawn)', async () => {
    const h = createHarness({ FAKE_PI_SESSION_ID: 'pi-preheat-warm-001' })
    const adapter = h.makeAdapter({ model: 'pi-gemini-4-neon', effortLevel: 'high' })
    const sessionIds: string[] = []
    const spawns: Array<Record<string, unknown>> = []
    adapter.on('session_id', (id: string) => sessionIds.push(id))
    adapter.on('spawn', (info: Record<string, unknown>) => spawns.push(info))

    try {
      assert.equal(adapter.hasWarmProcess, false)
      assert.equal(adapter.isRunning, false)
      assert.equal(adapter.hasNativeConversationHistory, false)

      const firstOutcome = await adapter.preheat({
        reason: 'composer_focus',
        model: 'pi-gemini-4-neon',
        effort: 'high',
      })
      assert.equal(firstOutcome, undefined)
      assert.equal(adapter.hasWarmProcess, true)
      assert.equal(adapter.isRunning, false)
      // Fresh preheat must NOT announce session_id or claim native history before turn 1!
      assert.equal(adapter.nativeSessionId, null)
      assert.equal(adapter.hasNativeConversationHistory, false)
      assert.deepEqual(sessionIds, [])
      assert.equal(spawns.length, 1)
      assert.equal(spawns[0]?.preheated, true)

      // Zero prompt commands issued during preheat (only get_state)
      const logsAfterPreheat = h.readLogs()
      assert.equal(logsAfterPreheat.filter((e) => e.event === 'spawn').length, 1)
      assert.equal(
        logsAfterPreheat.filter(
          (e) => e.event === 'cmd' && (e.cmd as Record<string, unknown>).type === 'prompt',
        ).length,
        0,
      )

      // Repeating preheat with same fingerprint is idempotent -> already_running, zero extra spawn
      const secondOutcome = await adapter.preheat({
        reason: 'composer_input',
        model: 'pi-gemini-4-neon',
        effort: 'high',
      })
      assert.equal(secondOutcome, 'already_running')
      assert.equal(h.readLogs().filter((e) => e.event === 'spawn').length, 1)

      // Turn 1 claims the warm process with zero respawn and publishes the deferred session_id
      const turn = adapter.submitTurn({
        input: 'First turn on preheated Pi',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Hello from Pi!')
      assert.equal(
        h.readLogs().filter((e) => e.event === 'spawn').length,
        1,
        'turn 1 must reuse preheated Pi process without respawning',
      )
      assert.equal(adapter.nativeSessionId, 'pi-preheat-warm-001')
      assert.equal(adapter.hasNativeConversationHistory, true)
      assert.deepEqual(sessionIds, ['pi-preheat-warm-001'])
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('re-enrolls the platform caller on each warm Pi turn without respawning', async () => {
    const h = createHarness()
    const sessionKey = 'agent:main:webchat:dm:pi-test-1'
    const adapter = h.makeAdapter({
      config: { version: 1, gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'fixture' },
        auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
        defaults: { model: 'pi-gemini-4-neon' } } as unknown as OpenClaudeConfig,
    })
    const relay = new SystemHelpRelay(async request => (request as { kind: string }).kind === 'refresh'
      ? { token: 'fixture', expiresAt: Date.now() + 60000 } : { items: [] })
    const end = relay.begin(adapter, 'fixture')
    const readCaller = () => readFileSync(join(piRoot(h.homeDir), 'launch', 's-' + piSessionHash(sessionKey), 'delegate-context'), 'utf8').trim()
    try {
      await adapter.preheat({ reason: 'composer_focus' })
      const catalog = { command: { kind: 'catalog' } }
      for (const traceId of ['a'.repeat(32), 'b'.repeat(32)]) {
        const old = readCaller()
        const scope = { sessionKey, agentId: 'main', traceId, callers: new Set<string>() }
        relay.openAttempt(adapter, sessionKey, () => true, scope)
        const turn = withinMcpCallerScope(scope, () => adapter.submitTurn({
          input: 'check status', traceId, onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
        }))
        await turn.submitted
        await assert.rejects(relay.requestMcp(old, catalog))
        assert.ok(await relay.requestMcp(readCaller(), catalog))
        assert.equal((await turn.summary)?.isError, false)
      }
      assert.equal(h.readLogs().filter(e => e.event === 'spawn').length, 1)
    } finally {
      end()
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('10. preheat returns skipped_engine cleanly when Google AI Ultra auth is missing', async () => {
    const h = createHarness({ OC_PI_SKIP_AUTH_PRECHECK: '0' })
    const adapter = h.makeAdapter()

    try {
      const outcome = await adapter.preheat({ reason: 'session_open' })
      assert.equal(outcome, 'skipped_engine')
      assert.equal(adapter.hasWarmProcess, false)
      assert.equal(h.readLogs().length, 0, 'must not spawn Pi CLI when auth is missing')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('11. concurrent preheat + submitTurn shares the single booting warm process without double spawn', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'slow-init', FAKE_PI_SESSION_ID: 'pi-race-001' })
    const adapter = h.makeAdapter({ model: 'pi-gemini-4-neon', effortLevel: 'high' })
    const sessionIds: string[] = []
    adapter.on('session_id', (id: string) => sessionIds.push(id))

    try {
      const preheatP = adapter.preheat({ reason: 'composer_focus' })
      await new Promise((r) => setTimeout(r, 25))
      const turn = adapter.submitTurn({
        input: 'Sent while preheat is still booting',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await Promise.all([preheatP, turn.submitted])
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Hello from Pi!')
      assert.equal(
        h.readLogs().filter((e) => e.event === 'spawn').length,
        1,
        'concurrent preheat + submitTurn must share the single warm process',
      )
      assert.deepEqual(sessionIds, ['pi-race-001'])
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('12. shutdown during in-flight preheat cancels cleanly and leaves no warm process alive', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'slow-init', FAKE_PI_SESSION_ID: 'pi-cancel-001' })
    const adapter = h.makeAdapter()

    try {
      const preheatP = adapter.preheat({ reason: 'session_open' })
      await new Promise((r) => setTimeout(r, 25))
      await adapter.shutdown()
      await preheatP.catch(() => {})
      assert.equal(adapter.hasWarmProcess, false)
      assert.equal(adapter.nativeSessionId, null)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('13. shouldForkPiSessionForCwd and isPiDifferentProjectResumeError accurately detect cross-cwd resumes', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'oc-pi-cwd-check-'))
    try {
      const oldCwd = join(sandbox, 'sessions', 's1')
      const projectCwd = join(sandbox, 'workspace')
      const sessionDir = join(sandbox, 'pi-sessions')
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(
        join(sessionDir, '2026-12-11T06-43-02-124Z_sess-old-001.jsonl'),
        `${JSON.stringify({ type: 'session', version: 3, id: 'sess-old-001', cwd: oldCwd })}\n`,
        'utf8',
      )

      assert.equal(shouldForkPiSessionForCwd(sessionDir, 'sess-old-001', oldCwd), false)
      assert.equal(shouldForkPiSessionForCwd(sessionDir, 'sess-old-001', projectCwd), true)
      assert.equal(shouldForkPiSessionForCwd(sessionDir, 'sess-old', projectCwd), true)
      assert.equal(shouldForkPiSessionForCwd(sessionDir, 'sess-missing', projectCwd), false)
      assert.equal(
        shouldForkPiSessionForCwd(sessionDir, join(sessionDir, 'sess-old-001.jsonl'), projectCwd),
        false,
      )

      assert.equal(
        _internals.isPiDifferentProjectResumeError(
          'Pi process exited (code=0, signal=null): Session found in different project: /tmp/old\nFork this session into current directory? [y/N] Aborted.',
        ),
        true,
      )
      assert.equal(
        _internals.isPiDifferentProjectResumeError('No session found matching abc'),
        false,
      )
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('14. proactive cross-cwd resume forks via --fork on first spawn and publishes forked session_id', async () => {
    const h = createHarness({ FAKE_PI_SESSION_ID: 'pi-forked-002' })
    const sessionKey = 'agent:main:webchat:dm:pi-cross-cwd-1'
    const sessionDir = join(h.homeDir, 'pi-agent', 'sessions', `s-${piSessionHash(sessionKey)}`)
    mkdirSync(sessionDir, { recursive: true })
    const oldSessionDirCwd = join(h.sandbox, 'sessions', 'pi-cross-cwd-1')
    writeFileSync(
      join(sessionDir, '2026-12-11T06-43-02-124Z_pi-orig-001.jsonl'),
      `${JSON.stringify({ type: 'session', version: 3, id: 'pi-orig-001', cwd: oldSessionDirCwd })}\n`,
      'utf8',
    )

    const adapter = h.makeAdapter({
      sessionKey,
      projectId: 'proj-1',
      resumeSessionId: 'pi-orig-001',
    })
    const sessionIds: string[] = []
    adapter.on('session_id', (id: string) => sessionIds.push(id))

    try {
      const turn = adapter.submitTurn({
        input: 'Continue after binding to project',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Hello from Pi!')
      assert.equal(adapter.nativeSessionId, 'pi-forked-002')
      assert.deepEqual(sessionIds, ['pi-forked-002'])

      const spawns = h.readLogs().filter((e) => e.event === 'spawn')
      assert.equal(spawns.length, 1, 'proactive header check avoids wasted --session spawn')
      const spawnArgs = spawns[0]!.args as string[]
      assert.ok(spawnArgs.includes('--fork'), `expected --fork in ${JSON.stringify(spawnArgs)}`)
      assert.equal(spawnArgs[spawnArgs.indexOf('--fork') + 1], 'pi-orig-001')
      assert.equal(spawnArgs.includes('--session'), false)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('15. reactive cross-cwd fallback retries once with --fork when Pi aborts interactive fork prompt', async () => {
    const h = createHarness({
      FAKE_PI_MODE: 'cross-cwd-abort',
      FAKE_PI_SESSION_ID: 'pi-forked-reactive-003',
    })
    const adapter = h.makeAdapter({
      sessionKey: 'agent:main:webchat:dm:pi-reactive-cwd',
      projectId: 'proj-1',
      resumeSessionId: 'pi-orig-reactive-001',
    })
    const sessionIds: string[] = []
    adapter.on('session_id', (id: string) => sessionIds.push(id))

    try {
      const turn = adapter.submitTurn({
        input: 'Continue after project bind without local header hit',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Hello from Pi!')
      assert.equal(adapter.nativeSessionId, 'pi-forked-reactive-003')
      assert.deepEqual(sessionIds, ['pi-forked-reactive-003'])

      const spawns = h.readLogs().filter((e) => e.event === 'spawn')
      assert.equal(spawns.length, 2, 'first --session aborted, second --fork succeeded')
      const firstArgs = spawns[0]!.args as string[]
      const secondArgs = spawns[1]!.args as string[]
      assert.ok(firstArgs.includes('--session'))
      assert.equal(firstArgs[firstArgs.indexOf('--session') + 1], 'pi-orig-reactive-001')
      assert.ok(secondArgs.includes('--fork'))
      assert.equal(secondArgs[secondArgs.indexOf('--fork') + 1], 'pi-orig-reactive-001')
      assert.equal(secondArgs.includes('--session'), false)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('16. error turn still increments sessionTotals.turns and totalCostUSD so turnIndex does not collide with prior turn', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'assistant-error' })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-err-turn-idx' })
    const sessionTotals = { totalCostUSD: 0.1, turns: 1 }
    try {
      const turn = adapter.submitTurn({
        input: 'Second turn that errors',
        onEvent: () => {},
        sessionTotals,
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(sessionTotals.turns, 2)
      assert.ok(Math.abs(sessionTotals.totalCostUSD - 0.12) < 1e-9)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('17. auto_retry_end success + clean subsequent message clears stale errorDetail and resolves turn as success', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'auto-retry-recovered' })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-auto-retry-ok' })
    const sessionTotals = { totalCostUSD: 0, turns: 1 }
    const events: EngineEvent[] = []
    try {
      const turn = adapter.submitTurn({
        input: 'Long task that hits transient overload then auto-retries',
        onEvent: (e) => events.push(e),
        sessionTotals,
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Recovered full answer!')
      assert.equal(sessionTotals.turns, 2)
      assert.equal(events.some((e) => e.kind === 'error'), false)
      assert.equal(events.some((e) => e.kind === 'final'), true)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('18. SessionManager manual Stop during Pi tool execution settles as USER_CANCELLED instead of ENGINE_ERROR', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'tool-abort', OC_PI_ABORT_GRACE_MS: '2000' })
    const sessionKey = 'agent:main:webchat:dm:pi-tool-stop-e2e'
    const adapter = h.makeAdapter({ sessionKey })
    const payloads: V3MasterSinkPayload[] = []
    const sink = {
      persistOrQueue: async (p: V3MasterSinkPayload) => {
        payloads.push(p)
        return { ok: true as const }
      },
      attemptOnce: async () => {
        throw new Error('not used in this test')
      },
    } as unknown as V3MasterSink
    setV3MasterSinkSingleton(sink)

    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
    } as unknown as OpenClaudeConfig)

    let toolStartedResolve!: () => void
    const toolStarted = new Promise<void>((resolve) => {
      toolStartedResolve = resolve
    })
    const streamEvents: SessionStreamEvent[] = []
    const session: AgentSession = {
      sessionKey,
      agentId: 'main',
      channel: 'webchat',
      peerId: 'pi-tool-stop-e2e',
      title: 'Pi Stop E2E',
      userId: 'user-3',
      runner: adapter,
      providerTag: 'pi',
      model: 'pi-gemini-4-neon',
      ccbSessionId: null,
      turns: 0,
      totalCostUSD: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      toolUseIdToName: new Map(),
      _currentDispatch: {
        userId: 'user-3',
        sessionId: 'pi-tool-stop-e2e',
        clientMessageId: 'cmid-pi-stop-1',
        dispatchId: '22222222-2222-4222-8222-222222222222',
        attemptNo: 1,
      },
    } as unknown as AgentSession
    ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(sessionKey, session)

    try {
      const turnDone = (
        sm as unknown as {
          _runOneTurn: (
            s: AgentSession,
            input: string,
            onEvent: (e: SessionStreamEvent) => void,
            clientMessageId?: string,
          ) => Promise<void>
        }
      )._runOneTurn(
        session,
        'Run a long bash command',
        (e) => {
          streamEvents.push(e)
          if (e.kind === 'block' && e.block.kind === 'tool_use' && e.block.partial === false) {
            toolStartedResolve()
          }
        },
        'cmid-pi-stop-1',
      )

      await toolStarted
      assert.equal(sm.interrupt(sessionKey, 'user'), true)
      await turnDone
      await sm.awaitPendingPersistence()

      assert.equal(payloads.length, 1, 'manual Stop must persist exactly one terminal turn outcome')
      const persisted = payloads[0]!
      assert.equal(persisted.status, 'interrupted')
      assert.equal(persisted.errorCode, 'USER_CANCELLED')
      assert.equal(persisted.errorDetail, '本轮已由用户停止。')
      assert.equal(persisted.tools?.length, 1)
      assert.equal(persisted.tools?.[0]?.completed, true)

      const errEvents = streamEvents.filter(
        (e): e is Extract<SessionStreamEvent, { kind: 'error' }> => e.kind === 'error',
      )
      assert.equal(errEvents.length, 1)
      assert.equal(
        (errEvents[0] as unknown as { errorCode?: string }).errorCode,
        'user_cancelled',
        'client wire errorCode must be user_cancelled (not engine_error)',
      )
    } finally {
      setV3MasterSinkSingleton(null)
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('19. interrupt() before prompt dispatch (mid-spawn slow-init) settles as interrupted without sending prompt or abort', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'slow-init' })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-pre-dispatch-stop' })
    const sessionIds: string[] = []
    adapter.on('session_id', (id: string) => sessionIds.push(id))

    try {
      const turn1 = adapter.submitTurn({
        input: 'Cancel me while spawning',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })

      // Wait until the child process has actually spawned and is waiting on slow-init get_state (120ms)
      const waitDeadline = Date.now() + 5_000
      while (
        Date.now() < waitDeadline &&
        !h.readLogs().some((l) => l.event === 'spawn')
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(
        h.readLogs().filter((l) => l.event === 'spawn').length,
        1,
        'child should be mid-spawn before interrupt',
      )
      assert.equal(adapter.interrupt('user'), true)

      await turn1.submitted
      const summary1 = await turn1.summary
      assert.ok(summary1)
      assert.equal(summary1.isError, true)
      assert.equal(summary1.stopReason, 'interrupted')
      assert.equal(summary1.errorDetail, 'Pi turn cancelled')
      assert.equal(adapter.nativeSessionId, null, 'unused pre-dispatch session must not be announced')
      assert.deepEqual(sessionIds, [])

      const logsAfterStop = h.readLogs()
      assert.equal(
        logsAfterStop.some((l) => l.event === 'cmd' && (l.cmd as Record<string, unknown>)?.type === 'prompt'),
        false,
        'prompt must NEVER be sent after pre-dispatch interrupt',
      )
      assert.equal(
        logsAfterStop.some((l) => l.event === 'cmd' && (l.cmd as Record<string, unknown>)?.type === 'abort'),
        false,
        'abort must NOT be sent to an idle process that never received prompt',
      )

      // Next turn should cleanly reuse the warm process without respawning
      const turn2 = adapter.submitTurn({
        input: 'Now actually run',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 1 },
        toolUseIdToName: new Map(),
      })
      await turn2.submitted
      const summary2 = await turn2.summary
      assert.ok(summary2)
      assert.equal(summary2.isError, false)
      assert.equal(summary2.assistantText, 'Hello from Pi!')
      assert.equal(adapter.nativeSessionId, 'pi-sess-12345678')
      assert.deepEqual(sessionIds, ['pi-sess-12345678'])
      assert.equal(
        h.readLogs().filter((l) => l.event === 'spawn').length,
        1,
        'warm process from cancelled turn1 should be reused by turn2',
      )
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('20. mid-stream half-open stall watchdog aborts hung LLM stream as retryable upstream_timeout and cleans up unexecuted tool drafts', async () => {
    const h = createHarness({
      FAKE_PI_MODE: 'mid-stream-stall',
      OC_PI_STREAM_STALL_TIMEOUT_MS: '80',
      OC_PI_FIRST_CHUNK_TIMEOUT_MS: '2000',
      OC_PI_ABORT_GRACE_MS: '400',
    })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-mid-stall' })
    const externalBillings: EngineExternalBillingEvent[] = []
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      const reqId = 'e'.repeat(32)
      const startedAt = Date.now()
      const turn = adapter.submitTurn({
        input: 'Trigger mid-stream stall',
        requestId: reqId,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      const elapsedMs = Date.now() - startedAt

      assert.ok(summary)
      assert.ok(elapsedMs < 2000, `expected fast stall abort, got ${elapsedMs}ms`)
      assert.equal(summary.isError, true)
      assert.equal(summary.stopReason, 'error', 'stall must settle as error, not user abort')
      assert.equal(summary.errorClass, 'upstream_timeout')
      assert.match(summary.errorDetail ?? '', /UPSTREAM_TIMEOUT.*mid_stream/)
      assert.equal(summary.tools.length, 0, 'unexecuted partial toolcall draft must be discarded')
      assert.equal(adapter.pendingToolCalls, 0)
      assert.equal(externalBillings.length, 1)
      assert.equal(externalBillings[0]?.terminalCode, 'ENGINE_ERROR')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('21. stream stall watchdog stays paused during long-running tool execution', async () => {
    const h = createHarness({
      FAKE_PI_MODE: 'slow-tool-exec',
      OC_PI_STREAM_STALL_TIMEOUT_MS: '60',
      OC_PI_FIRST_CHUNK_TIMEOUT_MS: '60',
    })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-slow-tool' })

    try {
      const turn = adapter.submitTurn({
        input: 'Run slow tool longer than stream stall threshold',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary

      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Tool done!')
      assert.equal(summary.tools.length, 1)
      assert.equal(summary.tools[0]?.completed, true)
      assert.equal(adapter.pendingToolCalls, 0)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('22. auto_retry after failed partial toolcall clears errorDetail, closes live orphan tool card, and discards it from durable summary', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'auto-retry-after-partial-tool' })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-retry-partial-tool' })
    const events: EngineEvent[] = []

    try {
      const turn = adapter.submitTurn({
        input: 'Retry after partial toolcall high-demand failure',
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary

      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Clean retry answer!')
      assert.equal(summary.tools.length, 0, 'orphaned partial tool from failed attempt must be cleaned up')
      assert.equal(adapter.pendingToolCalls, 0)

      const orphanResults = events.filter(
        (e) =>
          e.kind === 'block' &&
          e.block.kind === 'tool_result' &&
          e.block.toolUseBlockId === 'call_orphan',
      )
      assert.equal(
        orphanResults.length,
        1,
        'discarded partial tool_use must emit exactly one closing tool_result so live UI stops spinning',
      )
      const closeIdx = events.indexOf(orphanResults[0]!)
      const retryTextIdx = events.findIndex(
        (e) => e.kind === 'block' && e.block.kind === 'text' && e.block.text.includes('Clean retry answer!'),
      )
      assert.ok(retryTextIdx > closeIdx, 'orphan tool_result must close before retry assistant text arrives')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('23. mid-stream stall escalates to SIGTERM when hung subprocess ignores abort, closes live partial tool card, and settles as upstream_timeout', async () => {
    const h = createHarness({
      FAKE_PI_MODE: 'mid-stream-stall-unresponsive-abort',
      OC_PI_STREAM_STALL_TIMEOUT_MS: '60',
      OC_PI_FIRST_CHUNK_TIMEOUT_MS: '2000',
      OC_PI_ABORT_GRACE_MS: '80',
    })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-stall-kill' })
    const events: EngineEvent[] = []

    try {
      const turn = adapter.submitTurn({
        input: 'Trigger unresponsive abort stall',
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary

      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.stopReason, 'error')
      assert.equal(summary.errorClass, 'upstream_timeout')
      assert.match(summary.errorDetail ?? '', /UPSTREAM_TIMEOUT.*mid_stream/)
      assert.equal(summary.tools.length, 0, 'unexecuted partial tool draft must be discarded on stall kill')
      assert.equal(adapter.pendingToolCalls, 0)
      assert.equal(adapter.hasWarmProcess, false)
      assert.equal(
        events.some(
          (e) =>
            e.kind === 'block' &&
            e.block.kind === 'tool_result' &&
            e.block.toolUseBlockId === 'call_stalled',
        ),
        true,
        'stalled unexecuted tool_use must emit closing tool_result when finishPiTurnError runs',
      )
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('24. auto_retry_end with success=false and empty finalError never falls through to silent success', async () => {
    const h = createHarness({ FAKE_PI_MODE: 'auto-retry-failed-no-final-error' })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-retry-fail-empty' })
    const sessionTotals = { totalCostUSD: 0, turns: 2 }

    try {
      const turn = adapter.submitTurn({
        input: 'Retry fails without finalError',
        onEvent: () => {},
        sessionTotals,
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary

      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.errorDetail, 'Pi auto-retry failed')
      assert.equal(sessionTotals.turns, 3, 'failed retry turn must still advance sessionTotals.turns')
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })

  it('24. classifies Google AI Ultra 429 allowance error mentioning API key as quota/rate_limited instead of auth_error', async () => {
    const googleUltra429 =
      "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset. Learn more: https://ai.dev/connect"
    const h = createHarness({
      FAKE_PI_MODE: 'assistant-error',
      FAKE_PI_ERROR_MESSAGE: googleUltra429,
    })
    const adapter = h.makeAdapter({ sessionKey: 'agent:main:webchat:dm:pi-429-allowance' })
    const events: EngineEvent[] = []
    const externalBillings: EngineExternalBillingEvent[] = []
    adapter.on('external_billing', (b: EngineExternalBillingEvent) => externalBillings.push(b))

    try {
      const reqId = 'e'.repeat(32)
      const turn = adapter.submitTurn({
        input: 'Trigger Google AI Ultra monthly allowance 429',
        requestId: reqId,
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary

      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.errorClass, 'rate_limited')
      assert.equal(summary.errorKind, 'other')
      assert.equal(summary.errorDetail, googleUltra429)

      const errEvent = events.find((e) => e.kind === 'error')
      assert.ok(errEvent && errEvent.kind === 'error')
      assert.equal(errEvent.errorClass, 'rate_limited')

      assert.equal(externalBillings.length, 1)
      assert.equal(externalBillings[0]?.status, 'unavailable')
      assert.equal(externalBillings[0]?.terminalCode, 'QUOTA_UNAVAILABLE')

      // Unit boundary assertions for classifyPiUnavailable
      assert.equal(_internals.classifyPiUnavailable(googleUltra429), 'quota')
      assert.equal(
        _internals.classifyPiUnavailable(
          "You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey)",
        ),
        'quota',
      )
      assert.equal(
        _internals.classifyPiUnavailable(
          'Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.',
        ),
        'auth',
      )
      assert.equal(_internals.classifyPiUnavailable('Google token refresh failed: 400 invalid_grant'), 'auth')
      assert.equal(_internals.classifyPiUnavailable('401 Unauthorized: invalid api key'), 'auth')
      assert.equal(_internals.classifyPiUnavailable('Pi 尚未登录，请运行 oc-pi auth login google-ai-ultra'), 'auth')
      assert.equal(
        _internals.classifyPiUnavailable('gemini-4-neon is currently experiencing high demand'),
        null,
      )
      assert.equal(_internals.classifyPiUnavailable('failed to resolve author metadata'), null)
    } finally {
      await adapter.shutdown()
      h.cleanup()
    }
  })
})

it('Pi normalizes effort aliases before deciding whether to restart RPC', () => {
  const changes = { modelChanged: false, effortChanged: true, toolsetsChanged: false, prevEffort: 'med', nextEffort: 'medium' }
  assert.equal(PiAdapter.prototype.needsRestartForConfigChange(changes), false)
  assert.equal(PiAdapter.prototype.needsRestartForConfigChange({
    ...changes, modelChanged: true, prevModel: ' pi-gemini-4-neon ', nextModel: 'pi-gemini-4-neon',
  }), false)
  assert.equal(PiAdapter.prototype.needsRestartForConfigChange({ ...changes, nextEffort: 'high' }), true)
  assert.equal(PiAdapter.prototype.needsRestartForConfigChange({ ...changes, toolsetsChanged: true }), true)
})
