import { dirname, isAbsolute, sep } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { diagnosticTracker } from 'src/services/diagnosticTracking.js'
import { clearDeliveredDiagnosticsForFile } from 'src/services/lsp/LSPDiagnosticRegistry.js'
import { getLspServerManager } from 'src/services/lsp/manager.js'
import { notifyVscodeFileUpdated } from 'src/services/mcp/vscodeSdkMcp.js'
import { checkTeamMemSecrets } from 'src/services/teamMemorySync/teamMemSecretGuard.js'
import {
  activateConditionalSkillsForPaths,
  addSkillDirectories,
  discoverSkillDirsForPaths,
} from 'src/skills/loadSkillsDir.js'
import type { ToolUseContext } from 'src/Tool.js'
import { buildTool, type ToolDef } from 'src/Tool.js'
import { getCwd } from 'src/utils/cwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import { countLinesChanged, getPatchFromContents } from 'src/utils/diff.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { isENOENT } from 'src/utils/errors.js'
import {
  convertLeadingTabsToSpaces,
  FILE_NOT_FOUND_CWD_NOTE,
  findSimilarFile,
  getFileModificationTime,
  suggestPathUnderCwd,
  writeTextContent,
} from 'src/utils/file.js'
import {
  fileHistoryEnabled,
  fileHistoryTrackEdit,
} from 'src/utils/fileHistory.js'
import { logFileOperation } from 'src/utils/fileOperationAnalytics.js'
import {
  type LineEndingType,
  readFileSyncWithMetadata,
} from 'src/utils/fileRead.js'
import { formatFileSize } from 'src/utils/format.js'
import { getFsImplementation } from 'src/utils/fsOperations.js'
import { fetchSingleFileGitDiff, type ToolUseDiff } from 'src/utils/gitDiff.js'
import { logError } from 'src/utils/log.js'
import { expandPath } from 'src/utils/path.js'
import {
  checkWritePermissionForTool,
  matchingRuleForInput,
} from 'src/utils/permissions/filesystem.js'
import type { PermissionDecision } from 'src/utils/permissions/PermissionResult.js'
import { matchWildcardPattern } from 'src/utils/permissions/shellRuleMatching.js'
import { validateInputForSettingsFileEdit } from 'src/utils/settings/validateEditTool.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../NotebookEditTool/constants.js'
import {
  FILE_EDIT_TOOL_NAME,
  FILE_UNEXPECTEDLY_MODIFIED_ERROR,
} from './constants.js'
import {
  computeSnapshotHash,
  formatSnapshotMismatchError,
  planAnchoredEdits,
  type RelocatedEditInfo,
  validateAnchoredEditShape,
  verifySnapshotHash,
  withFileWriteLock,
} from './hashAnchor.js'
import { getEditToolDescription } from './prompt.js'
import {
  type FileEditInput,
  type FileEditOutput,
  inputSchema,
  outputSchema,
} from './types.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseRejectedMessage,
  userFacingName,
} from './UI.js'
import {
  areFileEditsInputsEquivalent,
  findActualString,
  getPatchForEdit,
} from './utils.js'

// V8/Bun string length limit is ~2^30 characters (~1 billion). For typical
// ASCII/Latin-1 files, 1 byte on disk = 1 character, so 1 GiB in stat bytes
// ≈ 1 billion characters ≈ the runtime string limit. Multi-byte UTF-8 files
// can be larger on disk per character, but 1 GiB is a safe byte-level guard
// that prevents OOM without being unnecessarily restrictive.
const MAX_EDIT_FILE_SIZE = 1024 * 1024 * 1024 // 1 GiB (stat bytes)

export const FileEditTool = buildTool({
  name: FILE_EDIT_TOOL_NAME,
  searchHint: 'modify file contents in place',
  maxResultSizeChars: 100_000,
  strict: true,
  async description() {
    return 'A tool for editing files'
  },
  async prompt() {
    return getEditToolDescription()
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Editing ${summary}` : 'Editing file'
  },
  get inputSchema() {
    return inputSchema()
  },
  get outputSchema() {
    return outputSchema()
  },
  toAutoClassifierInput(input) {
    if (input.anchored_edits && input.anchored_edits.length > 0) {
      return `${input.file_path}: ${input.anchored_edits.map(e => e.new_string).join('\n')}`
    }
    return `${input.file_path}: ${input.new_string ?? ''}`
  },
  getPath(input): string {
    return input.file_path
  },
  backfillObservableInput(input) {
    // hooks.mdx documents file_path as absolute; expand so hook allowlists
    // can't be bypassed via ~ or relative paths.
    if (typeof input.file_path === 'string') {
      input.file_path = expandPath(input.file_path)
    }
  },
  async preparePermissionMatcher({ file_path }) {
    return pattern => matchWildcardPattern(pattern, file_path)
  },
  async checkPermissions(input, context): Promise<PermissionDecision> {
    const appState = context.getAppState()
    return checkWritePermissionForTool(
      FileEditTool,
      input,
      appState.toolPermissionContext,
    )
  },
  renderToolUseMessage,
  renderToolResultMessage,
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  async validateInput(input: FileEditInput, toolUseContext: ToolUseContext) {
    const {
      file_path,
      old_string,
      new_string,
      replace_all = false,
      expected_snapshot_hash,
      anchored_edits,
    } = input
    // Use expandPath for consistent path normalization (especially on Windows
    // where "/" vs "\" can cause readFileState lookup mismatches)
    const fullFilePath = expandPath(file_path)

    const hasAnchoredEdits = anchored_edits !== undefined
    if (hasAnchoredEdits) {
      if (old_string !== undefined || new_string !== undefined) {
        return {
          result: false,
          behavior: 'ask',
          message:
            'Cannot specify both anchored_edits and old_string/new_string in the same Edit call. Use one mode or the other.',
          errorCode: 10,
        }
      }
      const shapeCheck = validateAnchoredEditShape(
        anchored_edits,
        expected_snapshot_hash,
      )
      if (!shapeCheck.ok) {
        return {
          result: false,
          behavior: 'ask',
          message: shapeCheck.message,
          errorCode: 10,
        }
      }
      const combinedNewString = anchored_edits.map(e => e.new_string).join('\n')
      const secretError = checkTeamMemSecrets(fullFilePath, combinedNewString)
      if (secretError) {
        return { result: false, message: secretError, errorCode: 0 }
      }
    } else {
      if (old_string === undefined || new_string === undefined) {
        return {
          result: false,
          behavior: 'ask',
          message:
            'Either old_string and new_string, or anchored_edits, must be provided.',
          errorCode: 10,
        }
      }
      // Reject edits to team memory files that introduce secrets
      const secretError = checkTeamMemSecrets(fullFilePath, new_string)
      if (secretError) {
        return { result: false, message: secretError, errorCode: 0 }
      }
      if (old_string === new_string) {
        return {
          result: false,
          behavior: 'ask',
          message:
            'No changes to make: old_string and new_string are exactly the same.',
          errorCode: 1,
        }
      }
    }

    // Check if path should be ignored based on permission settings
    const appState = toolUseContext.getAppState()
    const denyRule = matchingRuleForInput(
      fullFilePath,
      appState.toolPermissionContext,
      'edit',
      'deny',
    )
    if (denyRule !== null) {
      return {
        result: false,
        behavior: 'ask',
        message:
          'File is in a directory that is denied by your permission settings.',
        errorCode: 2,
      }
    }

    // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
    // On Windows, fs.existsSync() on UNC paths triggers SMB authentication which could
    // leak credentials to malicious servers. Let the permission check handle UNC paths.
    if (fullFilePath.startsWith('\\\\') || fullFilePath.startsWith('//')) {
      return { result: true }
    }

    const fs = getFsImplementation()

    // 预检：防止 OOM（超大文件）+ 防止编辑目录路径
    // 目录路径预检避免 AI 模型传入目录时触发原始 EISDIR 错误，
    // 确保模型拿到清晰、可操作的指引消息。
    try {
      const fileStat = await fs.stat(fullFilePath)
      // 预检：如果路径已是一个存在的目录，及时拒绝并给出指引
      // 避免 AI 模型传入目录路径后 Edit 工具读取文件时抛 EISDIR。
      if (fileStat.isDirectory()) {
        return {
          result: false,
          behavior: 'ask',
          message: `Cannot edit '${file_path}': the specified path is an existing directory. Use Bash ls to list files in this directory, or specify a filename path to edit a specific file.`,
          errorCode: 10,
        }
      }
      if (fileStat.size > MAX_EDIT_FILE_SIZE) {
        return {
          result: false,
          behavior: 'ask',
          message: `File is too large to edit (${formatFileSize(fileStat.size)}). Maximum editable file size is ${formatFileSize(MAX_EDIT_FILE_SIZE)}.`,
          errorCode: 10,
        }
      }
    } catch (e) {
      if (!isENOENT(e)) {
        throw e
      }
    }

    // Read the file as bytes first so we can detect encoding from the buffer
    // instead of calling detectFileEncoding (which does its own sync readSync
    // and would fail with a wasted ENOENT when the file doesn't exist).
    let fileContent: string | null
    try {
      const fileBuffer = await fs.readFileBytes(fullFilePath)
      const encoding: BufferEncoding =
        fileBuffer.length >= 2 &&
        fileBuffer[0] === 0xff &&
        fileBuffer[1] === 0xfe
          ? 'utf16le'
          : 'utf8'
      fileContent = fileBuffer.toString(encoding).replaceAll('\r\n', '\n')
    } catch (e) {
      if (isENOENT(e)) {
        fileContent = null
      } else {
        throw e
      }
    }

    // File doesn't exist
    if (fileContent === null) {
      // Empty old_string on nonexistent file means new file creation — valid (unless snapshot hash was requested)
      if (!hasAnchoredEdits && old_string === '') {
        if (expected_snapshot_hash !== undefined) {
          return {
            result: false,
            behavior: 'ask',
            message:
              'File does not exist; expected_snapshot_hash cannot match a non-existent file.',
            errorCode: 7,
          }
        }
        return { result: true }
      }
      // Try to find a similar file with a different extension
      const similarFilename = findSimilarFile(fullFilePath)
      const cwdSuggestion = await suggestPathUnderCwd(fullFilePath)
      let message = `File does not exist. ${FILE_NOT_FOUND_CWD_NOTE} ${getCwd()}.`

      if (cwdSuggestion) {
        message += ` Did you mean ${cwdSuggestion}?`
      } else if (similarFilename) {
        message += ` Did you mean ${similarFilename}?`
      }

      return {
        result: false,
        behavior: 'ask',
        message,
        errorCode: 4,
      }
    }

    if (fullFilePath.endsWith('.ipynb')) {
      return {
        result: false,
        behavior: 'ask',
        message: `File is a Jupyter Notebook. Use the ${NOTEBOOK_EDIT_TOOL_NAME} to edit this file.`,
        errorCode: 5,
      }
    }

    // Anchored edits path: verify against latest disk content without requiring prior readFileState/mtime
    if (hasAnchoredEdits && anchored_edits) {
      const plan = planAnchoredEdits(fileContent, anchored_edits, {
        expectedSnapshotHash: expected_snapshot_hash,
      })
      if (!plan.ok) {
        return {
          result: false,
          behavior: 'ask',
          message: plan.errorMessage,
          errorCode: plan.errorCode,
        }
      }
      const settingsValidationResult = validateInputForSettingsFileEdit(
        fullFilePath,
        fileContent,
        () => plan.updatedContent,
      )
      if (settingsValidationResult !== null) {
        return settingsValidationResult
      }
      return { result: true }
    }

    // Classic old_string/new_string path (validated non-undefined above)
    const classicOldString = old_string!
    const classicNewString = new_string!

    // File exists with empty old_string — only valid if file is empty
    if (classicOldString === '') {
      // Only reject if the file has content (for file creation attempt)
      if (fileContent.trim() !== '') {
        return {
          result: false,
          behavior: 'ask',
          message: 'Cannot create new file - file already exists.',
          errorCode: 3,
        }
      }
      if (expected_snapshot_hash !== undefined) {
        const snapCheck = verifySnapshotHash(
          fileContent,
          expected_snapshot_hash,
        )
        if (!snapCheck.ok) {
          return {
            result: false,
            behavior: 'ask',
            message: formatSnapshotMismatchError(
              fileContent,
              expected_snapshot_hash,
            ),
            errorCode: 7,
          }
        }
      }

      // Empty file with empty old_string is valid - we're replacing empty with content
      return {
        result: true,
      }
    }

    if (expected_snapshot_hash !== undefined) {
      const snapCheck = verifySnapshotHash(fileContent, expected_snapshot_hash)
      if (!snapCheck.ok) {
        return {
          result: false,
          behavior: 'ask',
          message: formatSnapshotMismatchError(
            fileContent,
            expected_snapshot_hash,
            { hintText: classicOldString },
          ),
          errorCode: 7,
        }
      }
    } else {
      const readTimestamp = toolUseContext.readFileState.get(fullFilePath)

      // Check if file exists and get its last modified time
      if (readTimestamp) {
        const lastWriteTime = getFileModificationTime(fullFilePath)
        if (lastWriteTime > readTimestamp.timestamp) {
          // Timestamp indicates modification, but on Windows timestamps can change
          // without content changes (cloud sync, antivirus, etc.). For full reads,
          // compare content as a fallback to avoid false positives.
          const isFullRead =
            readTimestamp.offset === undefined &&
            readTimestamp.limit === undefined
          if (isFullRead && fileContent === readTimestamp.content) {
            // Content unchanged, safe to proceed
          } else {
            return {
              result: false,
              behavior: 'ask',
              message:
                'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
              errorCode: 7,
            }
          }
        }
      }
    }

    const file = fileContent

    // Use findActualString to find exact match
    const actualOldString = findActualString(file, classicOldString)
    if (!actualOldString) {
      return {
        result: false,
        behavior: 'ask',
        message: `String to replace not found in file.\nString: ${classicOldString}`,
        meta: {
          isFilePathAbsolute: String(isAbsolute(file_path)),
        },
        errorCode: 8,
      }
    }

    const matches = file.split(actualOldString).length - 1

    // Check if we have multiple matches but replace_all is false
    if (matches > 1 && !replace_all) {
      return {
        result: false,
        behavior: 'ask',
        message: `Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${classicOldString}`,
        meta: {
          isFilePathAbsolute: String(isAbsolute(file_path)),
          actualOldString,
        },
        errorCode: 9,
      }
    }

    // Additional validation for Claude settings files
    const settingsValidationResult = validateInputForSettingsFileEdit(
      fullFilePath,
      file,
      () => {
        // Simulate the edit to get the final content using the exact same logic as the tool
        return replace_all
          ? file.replaceAll(actualOldString, classicNewString)
          : file.replace(actualOldString, classicNewString)
      },
    )

    if (settingsValidationResult !== null) {
      return settingsValidationResult
    }

    return { result: true, meta: { actualOldString } }
  },
  inputsEquivalent(input1, input2) {
    if (input1.file_path !== input2.file_path) {
      return false
    }
    if (input1.expected_snapshot_hash !== input2.expected_snapshot_hash) {
      return false
    }
    if (input1.anchored_edits !== undefined || input2.anchored_edits !== undefined) {
      return (
        JSON.stringify(input1.anchored_edits) ===
        JSON.stringify(input2.anchored_edits)
      )
    }
    return areFileEditsInputsEquivalent(
      {
        file_path: input1.file_path,
        edits: [
          {
            old_string: input1.old_string ?? '',
            new_string: input1.new_string ?? '',
            replace_all: input1.replace_all ?? false,
          },
        ],
      },
      {
        file_path: input2.file_path,
        edits: [
          {
            old_string: input2.old_string ?? '',
            new_string: input2.new_string ?? '',
            replace_all: input2.replace_all ?? false,
          },
        ],
      },
    )
  },
  async call(
    input: FileEditInput,
    {
      readFileState,
      userModified,
      updateFileHistoryState,
      dynamicSkillDirTriggers,
    },
    _,
    parentMessage,
  ) {
    const {
      file_path,
      old_string,
      new_string,
      replace_all = false,
      expected_snapshot_hash,
      anchored_edits,
    } = input
    const isAnchoredMode = anchored_edits !== undefined

    // 1. Get current state
    const fs = getFsImplementation()
    const absoluteFilePath = expandPath(file_path)

    // Discover skills from this file's path (fire-and-forget, non-blocking)
    // Skip in simple mode - no skills available
    const cwd = getCwd()
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)) {
      const newSkillDirs = await discoverSkillDirsForPaths(
        [absoluteFilePath],
        cwd,
      )
      if (newSkillDirs.length > 0) {
        // Store discovered dirs for attachment display
        for (const dir of newSkillDirs) {
          dynamicSkillDirTriggers?.add(dir)
        }
        // Don't await - let skill loading happen in the background
        addSkillDirectories(newSkillDirs).catch(() => {})
      }

      // Activate conditional skills whose path patterns match this file
      activateConditionalSkillsForPaths([absoluteFilePath], cwd)
    }

    await diagnosticTracker.beforeFileEdited(absoluteFilePath)

    // Ensure parent directory exists before the atomic read-modify-write section.
    // These awaits must stay OUTSIDE the critical section below — a yield between
    // the staleness check and writeTextContent lets concurrent edits interleave.
    await fs.mkdir(dirname(absoluteFilePath))
    if (fileHistoryEnabled()) {
      // Backup captures pre-edit content — safe to call before the staleness
      // check (idempotent v1 backup keyed on content hash; if staleness fails
      // later we just have an unused backup, not corrupt state).
      await fileHistoryTrackEdit(
        updateFileHistoryState,
        absoluteFilePath,
        parentMessage.uuid,
      )
    }

    // 2-6. Protect the entire read-verify-patch-write-state critical section
    // with an in-process queue + cross-process flock so concurrent processes
    // cannot lose writes.
    const {
      originalFileContents,
      updatedFile,
      patch,
      actualOldString,
      effectiveNewString,
      snapshotHash,
      relocatedEdits,
    } = await withFileWriteLock(absoluteFilePath, () => {
      const {
        content: diskContents,
        fileExists,
        encoding,
        lineEndings: endings,
      } = readFileForEdit(absoluteFilePath)

      if (isAnchoredMode && anchored_edits) {
        if (!fileExists) {
          throw new Error(`File does not exist: ${file_path}`)
        }
        const plan = planAnchoredEdits(diskContents, anchored_edits, {
          expectedSnapshotHash: expected_snapshot_hash,
        })
        if (!plan.ok) {
          throw new Error(plan.errorMessage)
        }
        const computedPatch = getPatchFromContents({
          filePath: absoluteFilePath,
          oldContent: convertLeadingTabsToSpaces(diskContents),
          newContent: convertLeadingTabsToSpaces(plan.updatedContent),
        })
        if (plan.updatedContent !== diskContents) {
          writeTextContent(
            absoluteFilePath,
            plan.updatedContent,
            encoding,
            endings,
          )
        }
        readFileState.set(absoluteFilePath, {
          content: plan.updatedContent,
          timestamp: getFileModificationTime(absoluteFilePath),
          offset: undefined,
          limit: undefined,
        })
        return {
          originalFileContents: diskContents,
          updatedFile: plan.updatedContent,
          patch: computedPatch,
          actualOldString: plan.replacedSnippet,
          effectiveNewString: plan.replacementSnippet,
          snapshotHash: plan.newSnapshotHash,
          relocatedEdits:
            plan.relocatedEdits.length > 0
              ? plan.relocatedEdits
              : (undefined as RelocatedEditInfo[] | undefined),
        }
      }

      if (old_string === undefined || new_string === undefined) {
        throw new Error(
          'Either old_string and new_string, or anchored_edits, must be provided.',
        )
      }

      if (fileExists) {
        if (expected_snapshot_hash !== undefined) {
          const snapCheck = verifySnapshotHash(
            diskContents,
            expected_snapshot_hash,
          )
          if (!snapCheck.ok) {
            throw new Error(
              formatSnapshotMismatchError(
                diskContents,
                expected_snapshot_hash,
                { hintText: old_string },
              ),
            )
          }
        } else {
          const lastWriteTime = getFileModificationTime(absoluteFilePath)
          const lastRead = readFileState.get(absoluteFilePath)
          if (!lastRead || lastWriteTime > lastRead.timestamp) {
            // Timestamp indicates modification, but on Windows timestamps can change
            // without content changes (cloud sync, antivirus, etc.). For full reads,
            // compare content as a fallback to avoid false positives.
            const isFullRead =
              lastRead &&
              lastRead.offset === undefined &&
              lastRead.limit === undefined
            const contentUnchanged =
              isFullRead && diskContents === lastRead.content
            if (!contentUnchanged) {
              throw new Error(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
            }
          }
        }
      } else if (expected_snapshot_hash !== undefined) {
        throw new Error(
          'File does not exist; expected_snapshot_hash cannot match a non-existent file.',
        )
      }

      // 3. Find the exact string in file content
      const matchedOldString =
        findActualString(diskContents, old_string) || old_string

      // 4. Generate patch
      const { patch: computedPatch, updatedFile: nextContent } = getPatchForEdit(
        {
          filePath: absoluteFilePath,
          fileContents: diskContents,
          oldString: matchedOldString,
          newString: new_string,
          replaceAll: replace_all,
        },
      )

      // 5. Write to disk
      writeTextContent(absoluteFilePath, nextContent, encoding, endings)

      // 6. Update read timestamp, to invalidate stale writes
      readFileState.set(absoluteFilePath, {
        content: nextContent,
        timestamp: getFileModificationTime(absoluteFilePath),
        offset: undefined,
        limit: undefined,
      })

      return {
        originalFileContents: diskContents,
        updatedFile: nextContent,
        patch: computedPatch,
        actualOldString: matchedOldString,
        effectiveNewString: new_string,
        snapshotHash:
          expected_snapshot_hash !== undefined
            ? computeSnapshotHash(nextContent)
            : undefined,
        relocatedEdits: undefined as RelocatedEditInfo[] | undefined,
      }
    })

    // Notify LSP servers about file modification (didChange) and save (didSave)
    const lspManager = getLspServerManager()
    if (lspManager) {
      // Clear previously delivered diagnostics so new ones will be shown
      clearDeliveredDiagnosticsForFile(`file://${absoluteFilePath}`)
      // didChange: Content has been modified
      lspManager
        .changeFile(absoluteFilePath, updatedFile)
        .catch((err: Error) => {
          logForDebugging(
            `LSP: Failed to notify server of file change for ${absoluteFilePath}: ${err.message}`,
          )
          logError(err)
        })
      // didSave: File has been saved to disk (triggers diagnostics in TypeScript server)
      lspManager.saveFile(absoluteFilePath).catch((err: Error) => {
        logForDebugging(
          `LSP: Failed to notify server of file save for ${absoluteFilePath}: ${err.message}`,
        )
        logError(err)
      })
    }

    // Notify VSCode about the file change for diff view
    notifyVscodeFileUpdated(absoluteFilePath, originalFileContents, updatedFile)

    // 7. Log events
    if (absoluteFilePath.endsWith(`${sep}CLAUDE.md`)) {
      logEvent('tengu_write_claudemd', {})
    }
    countLinesChanged(patch)

    logFileOperation({
      operation: 'edit',
      tool: 'FileEditTool',
      filePath: absoluteFilePath,
    })

    logEvent('tengu_edit_string_lengths', {
      oldStringBytes: Buffer.byteLength(actualOldString, 'utf8'),
      newStringBytes: Buffer.byteLength(effectiveNewString, 'utf8'),
      replaceAll: replace_all,
    })

    let gitDiff: ToolUseDiff | undefined
    if (
      isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_quartz_lantern', false)
    ) {
      const startTime = Date.now()
      const diff = await fetchSingleFileGitDiff(absoluteFilePath)
      if (diff) gitDiff = diff
      logEvent('tengu_tool_use_diff_computed', {
        isEditTool: true,
        durationMs: Date.now() - startTime,
        hasDiff: !!diff,
      })
    }

    // 8. Yield result
    const data: FileEditOutput = {
      filePath: file_path,
      oldString: actualOldString,
      newString: effectiveNewString,
      originalFile: originalFileContents,
      structuredPatch: patch,
      userModified: userModified ?? false,
      replaceAll: replace_all,
      ...(gitDiff && { gitDiff }),
      ...(snapshotHash !== undefined && { snapshotHash }),
      ...(relocatedEdits && relocatedEdits.length > 0 && { relocatedEdits }),
    }
    return {
      data,
    }
  },
  mapToolResultToToolResultBlockParam(data: FileEditOutput, toolUseID) {
    const { filePath, userModified, replaceAll, snapshotHash, relocatedEdits } =
      data
    const modifiedNote = userModified
      ? '.  The user modified your proposed changes before accepting them. '
      : ''

    let text = replaceAll
      ? `The file ${filePath} has been updated${modifiedNote}. All occurrences were successfully replaced.`
      : `The file ${filePath} has been updated successfully${modifiedNote}.`

    if (relocatedEdits && relocatedEdits.length > 0) {
      const summary = relocatedEdits
        .map(
          r =>
            `${r.originalStartLine}->${r.resolvedStartLine} (${r.lineDelta >= 0 ? `+${r.lineDelta}` : String(r.lineDelta)})`,
        )
        .join(', ')
      text += ` Auto-relocated ${relocatedEdits.length} drifted anchor(s): ${summary}.`
    }

    if (snapshotHash !== undefined) {
      text += `\n[snapshot_hash: ${snapshotHash}]`
    }

    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: text,
    }
  },
} satisfies ToolDef<ReturnType<typeof inputSchema>, FileEditOutput>)

// --

function readFileForEdit(absoluteFilePath: string): {
  content: string
  fileExists: boolean
  encoding: BufferEncoding
  lineEndings: LineEndingType
} {
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs
    const meta = readFileSyncWithMetadata(absoluteFilePath)
    return {
      content: meta.content,
      fileExists: true,
      encoding: meta.encoding,
      lineEndings: meta.lineEndings,
    }
  } catch (e) {
    if (isENOENT(e)) {
      return {
        content: '',
        fileExists: false,
        encoding: 'utf8',
        lineEndings: 'LF',
      }
    }
    throw e
  }
}
