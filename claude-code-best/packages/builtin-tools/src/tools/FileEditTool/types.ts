import { z } from 'zod/v4'
import { lazySchema } from 'src/utils/lazySchema.js'
import { semanticBoolean } from 'src/utils/semanticBoolean.js'

// Single hash-anchored edit range (1-based inclusive)
export const anchoredEditSchema = lazySchema(() =>
  z.strictObject({
    start_line: z
      .number()
      .int()
      .min(1)
      .describe('1-based inclusive start line number'),
    start_hash: z
      .string()
      .describe(
        '4-8 char hex SHA-256 prefix of start_line (from Read with include_line_hashes: true)',
      ),
    end_line: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Optional 1-based inclusive end line number (defaults to start_line)',
      ),
    end_hash: z
      .string()
      .optional()
      .describe(
        '4-8 char hex SHA-256 prefix of end_line (required when end_line > start_line)',
      ),
    new_string: z
      .string()
      .describe(
        'Replacement content for the anchored line range (empty string deletes the lines)',
      ),
  }),
)

export type AnchoredEdit = z.output<ReturnType<typeof anchoredEditSchema>>

// The input schema supporting both classic string-replace and hash-anchored edits
const inputSchema = lazySchema(() =>
  z.strictObject({
    file_path: z.string().describe('The absolute path to the file to modify'),
    old_string: z
      .string()
      .optional()
      .describe('The text to replace (required unless anchored_edits is used)'),
    new_string: z
      .string()
      .optional()
      .describe(
        'The text to replace it with (must be different from old_string; required unless anchored_edits is used)',
      ),
    replace_all: semanticBoolean(
      z.boolean().default(false).optional(),
    ).describe('Replace all occurrences of old_string (default false)'),
    expected_snapshot_hash: z
      .string()
      .optional()
      .describe(
        'Optional 8-char hex snapshot hash from Read(include_line_hashes: true) to guard against concurrent modification',
      ),
    anchored_edits: z
      .array(anchoredEditSchema())
      .min(1)
      .optional()
      .describe(
        'Optional hash-anchored line range edits with automatic drift relocation and conflict reporting',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

// Parsed output — what call() receives. z.output not z.input: with
// semanticBoolean the input side is unknown (preprocess accepts anything).
export type FileEditInput = z.output<InputSchema>

// Individual classic string-replace edit without file_path
export type EditInput = {
  old_string: string
  new_string: string
  replace_all?: boolean
}

// Runtime version where replace_all is always defined
export type FileEdit = {
  old_string: string
  new_string: string
  replace_all: boolean
}

export const hunkSchema = lazySchema(() =>
  z.object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(z.string()),
  }),
)

export const gitDiffSchema = lazySchema(() =>
  z.object({
    filename: z.string(),
    status: z.enum(['modified', 'added']),
    additions: z.number(),
    deletions: z.number(),
    changes: z.number(),
    patch: z.string(),
    repository: z
      .string()
      .nullable()
      .optional()
      .describe('GitHub owner/repo when available'),
  }),
)

export const relocatedEditSchema = lazySchema(() =>
  z.object({
    index: z.number(),
    originalStartLine: z.number(),
    originalEndLine: z.number(),
    resolvedStartLine: z.number(),
    resolvedEndLine: z.number(),
    lineDelta: z.number(),
  }),
)

// Output schema for FileEditTool
const outputSchema = lazySchema(() =>
  z.object({
    filePath: z.string().describe('The file path that was edited'),
    oldString: z.string().describe('The original string that was replaced'),
    newString: z.string().describe('The new string that replaced it'),
    originalFile: z
      .string()
      .describe('The original file contents before editing'),
    structuredPatch: z
      .array(hunkSchema())
      .describe('Diff patch showing the changes'),
    userModified: z
      .boolean()
      .describe('Whether the user modified the proposed changes'),
    replaceAll: z.boolean().describe('Whether all occurrences were replaced'),
    gitDiff: gitDiffSchema().optional(),
    snapshotHash: z
      .string()
      .optional()
      .describe('8-char hex snapshot hash of the file after edit'),
    relocatedEdits: z
      .array(relocatedEditSchema())
      .optional()
      .describe('Anchored edits that were auto-relocated due to line drift'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type FileEditOutput = z.infer<OutputSchema>

export { inputSchema, outputSchema }
