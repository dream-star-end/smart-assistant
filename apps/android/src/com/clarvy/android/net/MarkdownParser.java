package com.clarvy.android.net;

import com.clarvy.android.model.Models;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public final class MarkdownParser {

    public static final class ParsedAssistant {
        public String cleanedMarkdown = "";
        public List<Models.MarkdownBlock> blocks = new ArrayList<Models.MarkdownBlock>();
        public List<Models.OptionGroup> optionGroups = new ArrayList<Models.OptionGroup>();
        public String nextSuggestion = "";
    }

    private static final int FENCE_NOT_HANDLED = 0;
    private static final int FENCE_HANDLED_STRIP = 1;
    private static final int FENCE_HANDLED_KEEP_IN_CLEANED = 2;

    private static final String[] SCRIPT_EXTS = new String[] {
            ".sh ", ".bash ", ".py ", ".js ", ".mjs ", ".ts ", ".rb ", ".pl "
    };

    private static final Object SNAPSHOT_LOCK = new Object();
    private static final StreamingSnapshot[] STREAM_SNAPSHOTS = new StreamingSnapshot[2];
    private static int streamSnapshotCursor = 0;

    private static final int BLOCK_CACHE_MAX = 192;
    private static final java.util.LinkedHashMap<String, List<Models.MarkdownBlock>> PROSE_BLOCK_CACHE =
            new java.util.LinkedHashMap<String, List<Models.MarkdownBlock>>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, List<Models.MarkdownBlock>> eldest) {
                    return size() > BLOCK_CACHE_MAX;
                }
            };

    private static final class StreamingSnapshot {
        final int sourceLen;
        final String sourceRef;
        final int committedEndOffset;
        final String cleanedRef;
        final int cleanedPrefixLen;
        final List<Models.MarkdownBlock> blocks;
        final List<Models.OptionGroup> optionGroups;
        final String nextSuggestion;

        StreamingSnapshot(int sourceLen,
                          String sourceRef,
                          int committedEndOffset,
                          String cleanedRef,
                          int cleanedPrefixLen,
                          List<Models.MarkdownBlock> blocks,
                          List<Models.OptionGroup> optionGroups,
                          String nextSuggestion) {
            this.sourceLen = sourceLen;
            this.sourceRef = sourceRef;
            this.committedEndOffset = committedEndOffset;
            this.cleanedRef = cleanedRef;
            this.cleanedPrefixLen = cleanedPrefixLen;
            this.blocks = blocks;
            this.optionGroups = optionGroups;
            this.nextSuggestion = nextSuggestion;
        }
    }

    private MarkdownParser() {
    }

    public static ParsedAssistant parse(String rawText) {
        ParsedAssistant result = new ParsedAssistant();
        if (rawText == null || rawText.length() == 0) {
            return result;
        }

        final int totalLen = rawText.length();
        StringBuilder cleaned = new StringBuilder(totalLen);
        int startPos = 0;

        // Incremental prefix reuse for strictly growing streaming text (zero full-doc memoization).
        if (totalLen >= 256) {
            StreamingSnapshot matched = findStreamingSnapshot(rawText, totalLen);
            if (matched != null) {
                result.blocks.addAll(matched.blocks);
                result.optionGroups.addAll(matched.optionGroups);
                result.nextSuggestion = matched.nextSuggestion;
                cleaned.append(matched.cleanedRef, 0, matched.cleanedPrefixLen);
                startPos = matched.committedEndOffset;
            }
        }

        List<String> proseLines = new ArrayList<String>(16);

        boolean inFence = false;
        boolean inMathBlock = false;
        char fenceChar = '`';
        int fenceLen = 3;
        String fenceLang = "";
        StringBuilder fenceBody = new StringBuilder(128);
        int fenceLineCount = 0;
        String fenceOpenLine = "";

        int safeEndOffset = startPos;
        int safeBlockCount = result.blocks.size();
        int safeOptionCount = result.optionGroups.size();
        int safeCleanedLen = cleaned.length();
        String safeNextSuggestion = result.nextSuggestion;

        final boolean hasCr = rawText.indexOf('\r', startPos) >= 0;
        int pos = startPos;
        boolean endedWithNewline = false;

        while (pos <= totalLen) {
            final String line;
            final int nextPos;
            if (pos == totalLen) {
                if (!endedWithNewline) {
                    break;
                }
                line = "";
                nextPos = totalLen + 1;
                endedWithNewline = false;
            } else if (!hasCr) {
                int nl = rawText.indexOf('\n', pos);
                if (nl < 0) {
                    line = rawText.substring(pos, totalLen);
                    nextPos = totalLen + 1;
                    endedWithNewline = false;
                } else {
                    line = rawText.substring(pos, nl);
                    nextPos = nl + 1;
                    endedWithNewline = true;
                }
            } else {
                int lineEnd = pos;
                while (lineEnd < totalLen) {
                    char ch = rawText.charAt(lineEnd);
                    if (ch == '\n' || ch == '\r') {
                        break;
                    }
                    lineEnd++;
                }
                line = rawText.substring(pos, lineEnd);
                if (lineEnd >= totalLen) {
                    nextPos = totalLen + 1;
                    endedWithNewline = false;
                } else if (rawText.charAt(lineEnd) == '\r'
                        && lineEnd + 1 < totalLen
                        && rawText.charAt(lineEnd + 1) == '\n') {
                    nextPos = lineEnd + 2;
                    endedWithNewline = true;
                } else {
                    nextPos = lineEnd + 1;
                    endedWithNewline = true;
                }
            }
            pos = nextPos;

            if (!inFence) {
                if (inMathBlock) {
                    proseLines.add(line);
                    appendLine(cleaned, line);
                    String mTrim = line.trim();
                    if (mTrim.equals("$$") || mTrim.endsWith("$$")) {
                        inMathBlock = false;
                        flushProse(proseLines, result.blocks);
                        if (nextPos <= totalLen) {
                            safeEndOffset = nextPos;
                            safeBlockCount = result.blocks.size();
                            safeOptionCount = result.optionGroups.size();
                            safeCleanedLen = cleaned.length();
                            safeNextSuggestion = result.nextSuggestion;
                        }
                    }
                    continue;
                }
                FenceHeader header = parseFenceOpen(line);
                if (header != null) {
                    flushProse(proseLines, result.blocks);
                    inFence = true;
                    fenceChar = header.ch;
                    fenceLen = header.len;
                    fenceLang = header.lang;
                    fenceOpenLine = line;
                    fenceBody.setLength(0);
                    fenceLineCount = 0;
                    continue;
                }
                StickyFenceMatch sticky = parseStickySpecialFence(line);
                if (sticky != null) {
                    String prefix = line.substring(0, sticky.prefixEnd);
                    if (prefix.length() > 0) {
                        proseLines.add(prefix);
                        appendLine(cleaned, prefix);
                    }
                    flushProse(proseLines, result.blocks);
                    inFence = true;
                    fenceChar = '`';
                    fenceLen = sticky.len;
                    fenceLang = sticky.lang;
                    fenceOpenLine = line.substring(sticky.prefixEnd);
                    fenceBody.setLength(0);
                    fenceLineCount = 0;
                    continue;
                }
                if (isBlankLine(line)) {
                    if (!proseLines.isEmpty()) {
                        flushProse(proseLines, result.blocks);
                    }
                    appendLine(cleaned, line);
                    if (nextPos <= totalLen) {
                        safeEndOffset = nextPos;
                        safeBlockCount = result.blocks.size();
                        safeOptionCount = result.optionGroups.size();
                        safeCleanedLen = cleaned.length();
                        safeNextSuggestion = result.nextSuggestion;
                    }
                } else {
                    String trimmedLine = line.trim();
                    proseLines.add(line);
                    appendLine(cleaned, line);
                    if (trimmedLine.startsWith("$$")
                            && !(trimmedLine.length() >= 4 && trimmedLine.endsWith("$$"))) {
                        inMathBlock = true;
                    }
                }
            } else {
                if (isFenceClose(line, fenceChar, fenceLen)) {
                    String payload = fenceBody.toString();
                    int specialAction = tryHandleSpecialFence(fenceLang, payload, result);
                    if (specialAction == FENCE_NOT_HANDLED) {
                        Models.MarkdownBlock codeBlock = new Models.MarkdownBlock();
                        codeBlock.type = "code";
                        codeBlock.language = fenceLang;
                        codeBlock.text = payload;
                        result.blocks.add(codeBlock);

                        appendLine(cleaned, fenceOpenLine);
                        if (payload.length() > 0) {
                            appendLine(cleaned, payload);
                        }
                        appendLine(cleaned, line);
                    } else if (specialAction == FENCE_HANDLED_KEEP_IN_CLEANED) {
                        appendLine(cleaned, fenceOpenLine);
                        if (payload.length() > 0) {
                            appendLine(cleaned, payload);
                        }
                        appendLine(cleaned, line);
                    }
                    inFence = false;
                    fenceLang = "";
                    fenceOpenLine = "";
                    fenceBody.setLength(0);
                    fenceLineCount = 0;
                    if (nextPos <= totalLen) {
                        safeEndOffset = nextPos;
                        safeBlockCount = result.blocks.size();
                        safeOptionCount = result.optionGroups.size();
                        safeCleanedLen = cleaned.length();
                        safeNextSuggestion = result.nextSuggestion;
                    }
                } else {
                    if (fenceLineCount > 0) {
                        fenceBody.append('\n');
                    }
                    fenceBody.append(line);
                    fenceLineCount++;
                }
            }
        }

        if (inFence) {
            // Unclosed streaming fence: suppress incomplete special metadata blocks until complete,
            // render regular code blocks immediately, and recover non-JSON prose if a stray ```ui was never closed.
            String langLower = fenceLang.toLowerCase(Locale.US);
            String payload = fenceBody.toString();
            if (!isSpecialFenceLang(langLower)) {
                Models.MarkdownBlock codeBlock = new Models.MarkdownBlock();
                codeBlock.type = "code";
                codeBlock.language = fenceLang;
                codeBlock.text = payload;
                result.blocks.add(codeBlock);

                appendLine(cleaned, fenceOpenLine);
                if (payload.length() > 0) {
                    appendLine(cleaned, payload);
                }
            } else {
                String trimmedPayload = payload.trim();
                boolean looksLikeJson = trimmedPayload.length() == 0
                        || trimmedPayload.charAt(0) == '{'
                        || trimmedPayload.charAt(0) == '[';
                if (!looksLikeJson && !"next".equals(langLower) && fenceLineCount >= 2) {
                    // Stray unclosed ```ui/```options/```openui followed by normal prose: do not swallow prose.
                    appendProseLinesFromString(payload, proseLines, cleaned);
                    flushProse(proseLines, result.blocks);
                }
            }
        } else {
            flushProse(proseLines, result.blocks);
        }

        String cleanedStr = cleaned.toString();
        if (safeEndOffset >= 128 && safeEndOffset < totalLen) {
            saveStreamingSnapshot(
                    totalLen,
                    rawText,
                    safeEndOffset,
                    cleanedStr,
                    Math.min(safeCleanedLen, cleanedStr.length()),
                    new ArrayList<Models.MarkdownBlock>(result.blocks.subList(0, safeBlockCount)),
                    new ArrayList<Models.OptionGroup>(result.optionGroups.subList(0, safeOptionCount)),
                    safeNextSuggestion);
        }

        result.cleanedMarkdown = trimBlankEdges(cleanedStr);
        return result;
    }

    private static StreamingSnapshot findStreamingSnapshot(String rawText, int totalLen) {
        synchronized (SNAPSHOT_LOCK) {
            StreamingSnapshot best = null;
            for (int i = 0; i < STREAM_SNAPSHOTS.length; i++) {
                StreamingSnapshot snap = STREAM_SNAPSHOTS[i];
                if (snap != null
                        && totalLen > snap.sourceLen
                        && snap.committedEndOffset < totalLen
                        && (best == null || snap.committedEndOffset > best.committedEndOffset)
                        && rawText.regionMatches(0, snap.sourceRef, 0, snap.committedEndOffset)) {
                    best = snap;
                }
            }
            return best;
        }
    }

    private static void saveStreamingSnapshot(int sourceLen,
                                              String sourceRef,
                                              int committedEndOffset,
                                              String cleanedRef,
                                              int cleanedPrefixLen,
                                              List<Models.MarkdownBlock> blocks,
                                              List<Models.OptionGroup> optionGroups,
                                              String nextSuggestion) {
        StreamingSnapshot snap = new StreamingSnapshot(
                sourceLen, sourceRef, committedEndOffset, cleanedRef, cleanedPrefixLen,
                blocks, optionGroups, nextSuggestion);
        synchronized (SNAPSHOT_LOCK) {
            STREAM_SNAPSHOTS[streamSnapshotCursor] = snap;
            streamSnapshotCursor = (streamSnapshotCursor + 1) % STREAM_SNAPSHOTS.length;
        }
    }

    private static boolean isBlankLine(String line) {
        int len = line.length();
        for (int i = 0; i < len; i++) {
            if (line.charAt(i) > ' ') {
                return false;
            }
        }
        return true;
    }

    private static void appendProseLinesFromString(String text,
                                                   List<String> proseLines,
                                                   StringBuilder cleaned) {
        int pos = 0;
        int len = text.length();
        while (pos <= len) {
            int nl = text.indexOf('\n', pos);
            String ln = nl < 0 ? text.substring(pos) : text.substring(pos, nl);
            proseLines.add(ln);
            appendLine(cleaned, ln);
            if (nl < 0) {
                break;
            }
            pos = nl + 1;
        }
    }

    private static boolean isSpecialFenceLang(String langLower) {
        return "options".equals(langLower)
                || "next".equals(langLower)
                || "ui".equals(langLower)
                || "openui".equals(langLower);
    }

    private static int tryHandleSpecialFence(String fenceLang, String payload, ParsedAssistant out) {
        String langLower = fenceLang != null ? fenceLang.toLowerCase(Locale.US) : "";
        String trimmed = payload != null ? payload.trim() : "";

        if ("options".equals(langLower)) {
            parseOptionsPayload(trimmed, out.optionGroups);
            return FENCE_HANDLED_STRIP;
        }
        if ("next".equals(langLower)) {
            String suggestion = parseNextPayload(trimmed);
            if (suggestion.length() > 0) {
                out.nextSuggestion = suggestion;
            }
            return FENCE_HANDLED_STRIP;
        }
        if ("ui".equals(langLower)) {
            if (trimmed.length() == 0) {
                return FENCE_HANDLED_STRIP;
            }
            String uiType = "";
            String title = "";
            try {
                JSONObject obj = new JSONObject(trimmed);
                String type = obj.optString("type", "").trim().toLowerCase(Locale.US);
                if (isNextPredictionType(type) || (type.length() == 0 && obj.has("next"))) {
                    String text = extractNextSuggestionFromJson(obj);
                    if (text.length() > 0) {
                        out.nextSuggestion = text;
                    }
                    return FENCE_HANDLED_STRIP;
                }
                if ("options".equals(type)) {
                    parseOptionsJsonObject(obj, out.optionGroups);
                    return FENCE_HANDLED_STRIP;
                }
                uiType = normalizeUiCardType(type);
                title = obj.optString("title", "").trim();
            } catch (Exception ignored) {
                // Never degrade ```ui blocks into raw JSON code blocks
            }
            Models.MarkdownBlock uiBlock = new Models.MarkdownBlock();
            uiBlock.type = "ui_card";
            uiBlock.uiType = uiType.length() > 0 ? uiType : "card";
            uiBlock.uiPayloadJson = trimmed;
            uiBlock.text = title;
            out.blocks.add(uiBlock);
            return FENCE_HANDLED_KEEP_IN_CLEANED;
        }
        if ("openui".equals(langLower)) {
            if (trimmed.length() == 0) {
                return FENCE_HANDLED_STRIP;
            }
            String title = "";
            if (trimmed.startsWith("{")) {
                try {
                    JSONObject obj = new JSONObject(trimmed);
                    title = obj.optString("title", "").trim();
                } catch (Exception ignored) {
                }
            }
            Models.MarkdownBlock openUiBlock = new Models.MarkdownBlock();
            openUiBlock.type = "openui";
            openUiBlock.uiType = "openui";
            openUiBlock.uiPayloadJson = trimmed;
            openUiBlock.text = title;
            out.blocks.add(openUiBlock);
            return FENCE_HANDLED_KEEP_IN_CLEANED;
        }
        return FENCE_NOT_HANDLED;
    }

    private static boolean isNextPredictionType(String typeLower) {
        return "next".equals(typeLower)
                || "prediction".equals(typeLower)
                || "input-prediction".equals(typeLower)
                || "input_prediction".equals(typeLower)
                || "next-input".equals(typeLower)
                || "next_input".equals(typeLower);
    }

    private static String extractNextSuggestionFromJson(JSONObject obj) {
        if (obj == null) {
            return "";
        }
        String text = obj.optString("text", "").trim();
        if (text.length() > 0) {
            return text;
        }
        text = obj.optString("prompt", "").trim();
        if (text.length() > 0) {
            return text;
        }
        Object nextVal = obj.opt("next");
        if (nextVal instanceof String) {
            return ((String) nextVal).trim();
        }
        if (nextVal instanceof JSONObject) {
            JSONObject nested = (JSONObject) nextVal;
            String nt = nested.optString("text", "").trim();
            if (nt.length() > 0) {
                return nt;
            }
            nt = nested.optString("prompt", "").trim();
            if (nt.length() > 0) {
                return nt;
            }
        }
        return "";
    }

    private static String parseNextPayload(String trimmed) {
        if (trimmed.length() == 0) {
            return "";
        }
        if (trimmed.startsWith("{")) {
            try {
                JSONObject obj = new JSONObject(trimmed);
                String extracted = extractNextSuggestionFromJson(obj);
                if (extracted.length() > 0) {
                    return extracted;
                }
            } catch (Exception ignored) {
            }
        }
        return trimmed;
    }

    private static void parseOptionsPayload(String trimmed, List<Models.OptionGroup> out) {
        if (trimmed.length() == 0) {
            return;
        }
        try {
            if (trimmed.startsWith("{")) {
                JSONObject obj = new JSONObject(trimmed);
                parseOptionsJsonObject(obj, out);
            } else if (trimmed.startsWith("[")) {
                JSONArray arr = new JSONArray(trimmed);
                parseOptionsJsonArray(arr, out);
            }
        } catch (Exception ignored) {
        }
    }

    private static void parseOptionsJsonObject(JSONObject obj, List<Models.OptionGroup> out) {
        if (obj == null) {
            return;
        }
        JSONArray questions = obj.optJSONArray("questions");
        if (questions != null) {
            for (int i = 0; i < questions.length(); i++) {
                JSONObject qObj = questions.optJSONObject(i);
                if (qObj != null) {
                    Models.OptionGroup group = parseSingleOptionGroup(qObj);
                    if (!group.options.isEmpty()) {
                        out.add(group);
                    }
                }
            }
            return;
        }
        Models.OptionGroup single = parseSingleOptionGroup(obj);
        if (!single.options.isEmpty()) {
            out.add(single);
        }
    }

    private static void parseOptionsJsonArray(JSONArray arr, List<Models.OptionGroup> out) {
        if (arr == null || arr.length() == 0) {
            return;
        }
        JSONObject firstObj = arr.optJSONObject(0);
        if (firstObj != null && firstObj.has("options")) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject qObj = arr.optJSONObject(i);
                if (qObj != null) {
                    Models.OptionGroup group = parseSingleOptionGroup(qObj);
                    if (!group.options.isEmpty()) {
                        out.add(group);
                    }
                }
            }
            return;
        }
        Models.OptionGroup group = new Models.OptionGroup();
        parseOptionItems(arr, group.options);
        if (!group.options.isEmpty()) {
            out.add(group);
        }
    }

    private static Models.OptionGroup parseSingleOptionGroup(JSONObject obj) {
        Models.OptionGroup group = new Models.OptionGroup();
        group.question = obj.optString("question", "");
        if (group.question.length() == 0) {
            group.question = obj.optString("title", "");
        }
        group.multi = obj.optBoolean("multi", false)
                || obj.optBoolean("multiSelect", false)
                || obj.optBoolean("multi_select", false);
        JSONArray opts = obj.optJSONArray("options");
        if (opts == null) {
            opts = obj.optJSONArray("items");
        }
        if (opts != null) {
            parseOptionItems(opts, group.options);
        }
        return group;
    }

    private static void parseOptionItems(JSONArray arr, List<Models.OptionItem> out) {
        for (int i = 0; i < arr.length(); i++) {
            Object raw = arr.opt(i);
            if (raw instanceof JSONObject) {
                JSONObject itemObj = (JSONObject) raw;
                String label = itemObj.optString("label", "");
                if (label.length() == 0) {
                    label = itemObj.optString("title", "");
                }
                if (label.length() == 0) {
                    label = itemObj.optString("text", "");
                }
                String desc = itemObj.optString("desc", "");
                if (desc.length() == 0) {
                    desc = itemObj.optString("description", "");
                }
                if (label.length() > 0) {
                    out.add(new Models.OptionItem(label, desc));
                }
            } else if (raw instanceof String) {
                String label = ((String) raw).trim();
                if (label.length() > 0) {
                    out.add(new Models.OptionItem(label, ""));
                }
            }
        }
    }

    private static void flushProse(List<String> proseLines, List<Models.MarkdownBlock> blocks) {
        if (proseLines.isEmpty()) {
            return;
        }
        int n = proseLines.size();
        String cacheKey = null;
        if (n == 1) {
            String single = proseLines.get(0);
            if (single.length() >= 32 && single.length() <= 2048) {
                cacheKey = single;
            }
        } else if (n <= 24) {
            int estLen = n;
            for (int i = 0; i < n; i++) {
                estLen += proseLines.get(i).length();
                if (estLen > 2048) {
                    break;
                }
            }
            if (estLen >= 48 && estLen <= 2048) {
                StringBuilder kb = new StringBuilder(estLen);
                for (int i = 0; i < n; i++) {
                    if (i > 0) {
                        kb.append('\n');
                    }
                    kb.append(proseLines.get(i));
                }
                cacheKey = kb.toString();
            }
        }
        if (cacheKey != null) {
            List<Models.MarkdownBlock> cached;
            synchronized (PROSE_BLOCK_CACHE) {
                cached = PROSE_BLOCK_CACHE.get(cacheKey);
            }
            if (cached != null) {
                blocks.addAll(cached);
                proseLines.clear();
                return;
            }
        }
        int beforeSize = blocks.size();
        int idx = 0;
        StringBuilder paragraph = new StringBuilder();

        while (idx < n) {
            String line = proseLines.get(idx);
            String trimmed = line.trim();

            if (trimmed.length() == 0) {
                flushParagraph(paragraph, blocks);
                idx++;
                continue;
            }

            // Horizontal rule
            if (isHorizontalRule(trimmed)) {
                flushParagraph(paragraph, blocks);
                Models.MarkdownBlock hrBlock = new Models.MarkdownBlock();
                hrBlock.type = "hr";
                blocks.add(hrBlock);
                idx++;
                continue;
            }

            // GFM Table (header row + separator row + 0..N data rows)
            if (idx + 1 < n && line.indexOf('|') >= 0) {
                List<String> headers = matchTableHeaderAndSeparator(line, proseLines.get(idx + 1));
                if (headers != null) {
                    flushParagraph(paragraph, blocks);
                    int colCount = headers.size();
                    Models.MarkdownBlock tableBlock = new Models.MarkdownBlock();
                    tableBlock.type = "table";
                    tableBlock.tableHeaders.addAll(headers);
                    StringBuilder fallbackText = new StringBuilder();
                    appendTableFallbackRow(fallbackText, headers);
                    idx += 2;
                    while (idx < n) {
                        String rowLine = proseLines.get(idx);
                        if (rowLine.indexOf('|') < 0) {
                            break;
                        }
                        String rowTrim = rowLine.trim();
                        if (rowTrim.length() == 0
                                || isHorizontalRule(rowTrim)
                                || parseHeadingLevel(rowTrim) > 0
                                || rowTrim.startsWith(">")) {
                            break;
                        }
                        List<String> rawCells = splitTableRow(rowLine);
                        List<String> normCells = new ArrayList<String>(colCount);
                        for (int c = 0; c < colCount; c++) {
                            normCells.add(c < rawCells.size() ? rawCells.get(c) : "");
                        }
                        tableBlock.tableRows.add(normCells);
                        appendTableFallbackRow(fallbackText, normCells);
                        idx++;
                    }
                    tableBlock.text = fallbackText.toString();
                    blocks.add(tableBlock);
                    continue;
                }
            }

            // Heading (# .. ###)
            int headingLevel = parseHeadingLevel(trimmed);
            if (headingLevel > 0) {
                flushParagraph(paragraph, blocks);
                int hashes = 0;
                while (hashes < trimmed.length() && trimmed.charAt(hashes) == '#') {
                    hashes++;
                }
                String headingText = trimmed.substring(hashes).trim();
                // Strip optional trailing hashes
                while (headingText.endsWith("#") && headingText.length() > 1) {
                    headingText = headingText.substring(0, headingText.length() - 1).trim();
                }
                Models.MarkdownBlock block = new Models.MarkdownBlock();
                block.type = "heading";
                block.level = headingLevel;
                block.text = headingText;
                blocks.add(block);
                idx++;
                continue;
            }

            // Blockquote
            if (trimmed.startsWith(">")) {
                flushParagraph(paragraph, blocks);
                StringBuilder quote = new StringBuilder();
                while (idx < n) {
                    String qTrim = proseLines.get(idx).trim();
                    if (!qTrim.startsWith(">")) {
                        break;
                    }
                    String qContent = qTrim.substring(1);
                    if (qContent.startsWith(" ")) {
                        qContent = qContent.substring(1);
                    }
                    if (quote.length() > 0) {
                        quote.append('\n');
                    }
                    quote.append(qContent);
                    idx++;
                }
                Models.MarkdownBlock block = new Models.MarkdownBlock();
                block.type = "quote";
                block.text = quote.toString();
                blocks.add(block);
                continue;
            }

            // Standalone image ![alt](url) or standalone artifact/media path
            Models.MarkdownBlock standaloneMedia = tryParseStandaloneMediaLine(trimmed);
            if (standaloneMedia != null) {
                flushParagraph(paragraph, blocks);
                blocks.add(standaloneMedia);
                idx++;
                continue;
            }

            // Standalone display math block: $$...$$ (single-line or multi-line)
            if (trimmed.startsWith("$$")) {
                flushParagraph(paragraph, blocks);
                StringBuilder mathBuf = new StringBuilder();
                if (trimmed.length() >= 4 && trimmed.endsWith("$$")) {
                    mathBuf.append(trimmed.substring(2, trimmed.length() - 2).trim());
                    idx++;
                } else {
                    String afterOpen = trimmed.substring(2).trim();
                    if (afterOpen.length() > 0) {
                        mathBuf.append(afterOpen);
                    }
                    idx++;
                    while (idx < n) {
                        String mLine = proseLines.get(idx);
                        String mTrim = mLine.trim();
                        if (mTrim.equals("$$")) {
                            idx++;
                            break;
                        }
                        if (mTrim.endsWith("$$")) {
                            String beforeClose = mTrim.substring(0, mTrim.length() - 2).trim();
                            if (beforeClose.length() > 0) {
                                if (mathBuf.length() > 0) mathBuf.append('\n');
                                mathBuf.append(beforeClose);
                            }
                            idx++;
                            break;
                        }
                        if (mathBuf.length() > 0) mathBuf.append('\n');
                        mathBuf.append(mTrim);
                        idx++;
                    }
                }
                String formattedMath = formatMathExpression(mathBuf.toString());
                if (formattedMath.length() > 0) {
                    Models.MarkdownBlock mathBlock = new Models.MarkdownBlock();
                    mathBlock.type = "math";
                    mathBlock.text = formattedMath;
                    blocks.add(mathBlock);
                }
                continue;
            }

            // List (unordered or ordered, supporting 2-level nested indentation)
            ListItemMatch firstListItem = parseListItem(line);
            if (firstListItem != null) {
                flushParagraph(paragraph, blocks);
                Models.MarkdownBlock block = new Models.MarkdownBlock();
                block.type = "list";
                block.ordered = firstListItem.ordered;
                block.startNumber = firstListItem.ordered ? firstListItem.number : 1;
                StringBuilder joined = new StringBuilder();
                while (idx < n) {
                    ListItemMatch item = parseListItem(proseLines.get(idx));
                    if (item == null) {
                        break;
                    }
                    if (item.level == 0 && item.ordered != block.ordered) {
                        break;
                    }
                    String cleanedItem = extractInlineMediaFromText(item.text, block.inlineMedia);
                    block.items.add(cleanedItem);
                    block.itemLevels.add(Integer.valueOf(item.level));
                    if (joined.length() > 0) {
                        joined.append('\n');
                    }
                    joined.append(cleanedItem);
                    idx++;
                }
                block.text = joined.toString();
                blocks.add(block);
                continue;
            }

            if (paragraph.length() > 0) {
                paragraph.append('\n');
            }
            paragraph.append(line);
            idx++;
        }

        flushParagraph(paragraph, blocks);
        if (cacheKey != null && blocks.size() > beforeSize) {
            List<Models.MarkdownBlock> produced = new ArrayList<Models.MarkdownBlock>(
                    blocks.subList(beforeSize, blocks.size()));
            synchronized (PROSE_BLOCK_CACHE) {
                PROSE_BLOCK_CACHE.put(cacheKey, produced);
            }
        }
        proseLines.clear();
    }

    private static void flushParagraph(StringBuilder paragraph, List<Models.MarkdownBlock> blocks) {
        if (paragraph.length() == 0) {
            return;
        }
        String text = paragraph.toString().trim();
        paragraph.setLength(0);
        if (text.length() == 0) {
            return;
        }
        Models.MarkdownBlock block = new Models.MarkdownBlock();
        block.type = "paragraph";
        block.text = extractInlineMediaFromText(text, block.inlineMedia);
        if (block.text.trim().length() == 0 && !block.inlineMedia.isEmpty()) {
            for (int i = 0; i < block.inlineMedia.size(); i++) {
                Models.MediaAttachment att = block.inlineMedia.get(i);
                Models.MarkdownBlock mb = new Models.MarkdownBlock();
                mb.type = "media";
                mb.mediaKind = att.kind;
                mb.mediaUrl = att.url;
                mb.filename = att.filename;
                mb.mediaAlt = att.filename;
                mb.text = att.filename;
                blocks.add(mb);
            }
            return;
        }
        blocks.add(block);
    }

    public static boolean isSignableContainerPath(String raw) {
        if (raw == null) {
            return false;
        }
        String s = normalizePathCandidate(raw);
        return isArtifactContainerPath(s) || s.startsWith("/tmp/");
    }

    private static boolean isArtifactContainerPath(String s) {
        if (s == null) {
            return false;
        }
        return s.startsWith("/home/agent/.openclaude/generated/")
                || s.startsWith("/home/agent/.openclaude/uploads/")
                || s.startsWith("/root/.openclaude/generated/")
                || s.startsWith("/root/.openclaude/uploads/");
    }

    private static String normalizePathCandidate(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        if (s.length() >= 2 && ((s.startsWith("`") && s.endsWith("`"))
                || (s.startsWith("\"") && s.endsWith("\""))
                || (s.startsWith("'") && s.endsWith("'")))) {
            s = s.substring(1, s.length() - 1).trim();
        }
        if (s.regionMatches(true, 0, "file:///", 0, 8)) {
            String stripped = s.substring(7);
            if (isArtifactContainerPath(stripped)) {
                s = stripped;
            }
        }
        return s;
    }

    private static Models.MarkdownBlock tryParseStandaloneMediaLine(String trimmed) {
        if (trimmed == null || trimmed.length() < 4) {
            return null;
        }
        char c0 = trimmed.charAt(0);
        if (c0 != '!' && c0 != '/' && c0 != '`' && c0 != '"' && c0 != '\'' && c0 != 'f' && c0 != 'F') {
            return null;
        }
        // 1. Standalone Markdown image: ![alt](url)
        if (c0 == '!' && trimmed.charAt(1) == '[') {
            int closeBracket = trimmed.indexOf("](");
            if (closeBracket > 1 && trimmed.endsWith(")")) {
                int closeParen = findBalancedCloseParen(trimmed, closeBracket + 2);
                if (closeParen == trimmed.length() - 1) {
                    String alt = trimmed.substring(2, closeBracket).trim();
                    String url = normalizePathCandidate(trimmed.substring(closeBracket + 2, closeParen));
                    if (isValidMediaOrImageUrl(url)) {
                        Models.MarkdownBlock mb = new Models.MarkdownBlock();
                        mb.type = "media";
                        String kind = classifyExtensionKind(url);
                        mb.mediaKind = kind.length() > 0 ? kind : "image";
                        mb.mediaUrl = url;
                        mb.mediaAlt = alt;
                        String base = extractBasename(url, "");
                        if (base.length() == 0 || "media-signed".equals(base)) {
                            base = alt.length() > 0 ? alt : "图片";
                        }
                        mb.filename = base;
                        mb.text = mb.filename;
                        return mb;
                    }
                }
            }
        }

        // 2. Standalone artifact path (possibly wrapped in backticks or quotes)
        String cand = normalizePathCandidate(trimmed);
        Models.MediaAttachment att = classifyEmbedCandidate(cand, "");
        if (att != null) {
            Models.MarkdownBlock mb = new Models.MarkdownBlock();
            mb.type = "media";
            mb.mediaKind = att.kind;
            mb.mediaUrl = att.url;
            mb.mediaAlt = att.filename;
            mb.filename = att.filename;
            mb.text = att.filename;
            return mb;
        }
        return null;
    }

    private static int findBalancedCloseParen(String src, int start) {
        int n = src.length();
        int depth = 1;
        for (int i = start; i < n; i++) {
            char ch = src.charAt(i);
            if (ch == '\n' || ch == '\r') {
                return -1;
            }
            if (ch == '\\' && i + 1 < n) {
                i++;
                continue;
            }
            if (ch == '(') {
                depth++;
            } else if (ch == ')') {
                depth--;
                if (depth == 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    private static boolean containsInlineMediaTrigger(String src) {
        if (src.indexOf('/') < 0 && src.indexOf('!') < 0) {
            return false;
        }
        return src.indexOf("![") >= 0
                || src.indexOf("/home/") >= 0
                || src.indexOf("/root/") >= 0
                || src.indexOf("/api/media") >= 0;
    }

    private static String extractInlineMediaFromText(String src, List<Models.MediaAttachment> outMedia) {
        if (src == null || src.length() == 0) {
            return "";
        }
        if (!containsInlineMediaTrigger(src)) {
            return src;
        }
        StringBuilder sb = new StringBuilder(src.length());
        int n = src.length();
        int i = 0;
        while (i < n) {
            char c = src.charAt(i);
            // Inline Markdown image: ![alt](url)
            if (c == '!' && i + 1 < n && src.charAt(i + 1) == '[') {
                int closeBracket = src.indexOf("](", i + 2);
                if (closeBracket > i + 1) {
                    int closeParen = findBalancedCloseParen(src, closeBracket + 2);
                    if (closeParen > closeBracket + 2) {
                        String alt = src.substring(i + 2, closeBracket).trim();
                        String url = normalizePathCandidate(src.substring(closeBracket + 2, closeParen));
                        if (isValidMediaOrImageUrl(url)) {
                            Models.MediaAttachment att = new Models.MediaAttachment();
                            String kind = classifyExtensionKind(url);
                            att.kind = kind.length() > 0 ? kind : "image";
                            att.url = url;
                            String base = extractBasename(url, "");
                            if (base.length() == 0 || "media-signed".equals(base)) {
                                base = alt.length() > 0 ? alt : "图片";
                            }
                            att.filename = base;
                            att.mimeType = inferMimeType(att.filename, att.kind);
                            addUniqueMedia(outMedia, att);
                            i = closeParen + 1;
                            continue;
                        }
                    }
                }
            }

            // Inline backtick code containing a deliverable artifact path: `/home/agent/.openclaude/...`
            if (c == '`') {
                int end = src.indexOf('`', i + 1);
                if (end > i + 1) {
                    String inner = src.substring(i + 1, end);
                    Models.MediaAttachment att = classifyEmbedCandidate(normalizePathCandidate(inner), "");
                    if (att != null) {
                        addUniqueMedia(outMedia, att);
                        sb.append('`').append(att.filename).append('`');
                        i = end + 1;
                        continue;
                    }
                }
            }

            // Bare artifact path or signed media path in prose
            if (c == '/' && (isArtifactPrefixAt(src, i) || isSignedMediaPrefixAt(src, i)) && isPathStartBoundary(src, i)) {
                int end = scanArtifactPathEnd(src, i);
                if (end > i) {
                    String rawPath = src.substring(i, end);
                    Models.MediaAttachment att = classifyEmbedCandidate(rawPath, "");
                    if (att != null) {
                        addUniqueMedia(outMedia, att);
                        sb.append('`').append(att.filename).append('`');
                        i = end;
                        continue;
                    }
                }
            }

            // file:///home/agent/.openclaude/(generated|uploads)/...
            if ((c == 'f' || c == 'F') && src.regionMatches(true, i, "file:///", 0, 8)
                    && isArtifactPrefixAt(src, i + 7)) {
                int end = scanArtifactPathEnd(src, i + 7);
                if (end > i + 7) {
                    String rawPath = src.substring(i + 7, end);
                    Models.MediaAttachment att = classifyEmbedCandidate(rawPath, "");
                    if (att != null) {
                        addUniqueMedia(outMedia, att);
                        sb.append('`').append(att.filename).append('`');
                        i = end;
                        continue;
                    }
                }
            }

            sb.append(c);
            i++;
        }
        return sb.toString();
    }

    private static boolean isSignedMediaPrefixAt(String src, int idx) {
        return src.startsWith("/api/media-signed?", idx);
    }

    private static boolean isArtifactPrefixAt(String src, int idx) {
        return src.startsWith("/home/agent/.openclaude/generated/", idx)
                || src.startsWith("/home/agent/.openclaude/uploads/", idx)
                || src.startsWith("/root/.openclaude/generated/", idx)
                || src.startsWith("/root/.openclaude/uploads/", idx);
    }

    private static boolean isPathStartBoundary(String src, int idx) {
        if (idx <= 0) {
            return true;
        }
        char prev = src.charAt(idx - 1);
        return Character.isWhitespace(prev) || prev == ':' || prev == '：' || prev == '(' || prev == '（'
                || prev == '[' || prev == '【' || prev == ',' || prev == '，' || prev == '"' || prev == '\'';
    }

    private static int scanArtifactPathEnd(String src, int start) {
        int n = src.length();
        int i = start;
        while (i < n) {
            char ch = src.charAt(i);
            if (ch == '\r' || ch == '\n' || ch == '\t' || ch == ' '
                    || ch == '<' || ch == '>' || ch == '"' || ch == '\'' || ch == '`'
                    || ch == ')' || ch == ']' || ch == '（' || ch == '）' || ch == '【' || ch == '】'
                    || ch == '，' || ch == '。' || ch == '；' || ch == '！' || ch == '？'
                    || ch == '、' || ch == '《' || ch == '》' || ch == '」' || ch == '』') {
                break;
            }
            i++;
        }
        while (i > start) {
            char last = src.charAt(i - 1);
            if (last == '.' || last == ',' || last == ';' || last == ':' || last == '!' || last == '?') {
                i--;
            } else {
                break;
            }
        }
        return i;
    }

    private static boolean isValidMediaOrImageUrl(String url) {
        if (url == null || url.length() == 0) {
            return false;
        }
        if (hasShellMeta(url)) {
            return false;
        }
        if (url.startsWith("https://") || url.startsWith("http://") || url.startsWith("/api/media")) {
            return true;
        }
        if (isArtifactContainerPath(url) || url.startsWith("/tmp/")) {
            return !url.endsWith("/") && !hasPathTraversal(url);
        }
        return false;
    }

    private static Models.MediaAttachment classifyEmbedCandidate(String raw, String alt) {
        if (raw == null || raw.length() == 0) {
            return null;
        }
        String s = normalizePathCandidate(raw);
        if (s.length() == 0 || hasShellMeta(s)) {
            return null;
        }
        boolean isArtifact = isArtifactContainerPath(s);
        boolean isApiMedia = s.startsWith("/api/media");
        boolean isContainer = s.startsWith("/") && !s.startsWith("//") && !s.startsWith("/api/");
        if (!isArtifact && !isApiMedia) {
            return null;
        }
        if (containsWhitespace(s)) {
            if (!isArtifact) {
                return null;
            }
            if (looksLikeCommandInvocation(s)) {
                return null;
            }
        }
        if (isContainer) {
            if (s.endsWith("/") || hasPathTraversal(s)) {
                return null;
            }
        }
        String basename = extractBasename(s, "");
        String ext = extractValidExtension(basename);
        boolean isOpaqueSignedMedia = s.startsWith("/api/media-signed?") && s.indexOf("t=") > 0;
        if (ext.length() == 0 && !isOpaqueSignedMedia) {
            return null;
        }
        String kind = classifyExtension(ext);
        if (kind.length() == 0) {
            kind = "file";
        }
        Models.MediaAttachment att = new Models.MediaAttachment();
        att.kind = kind;
        att.url = s;
        if (isOpaqueSignedMedia && (basename.length() == 0 || "media-signed".equals(basename))) {
            att.filename = (alt != null && alt.length() > 0) ? alt : "媒体文件";
        } else {
            att.filename = (basename.length() > 0) ? basename : (alt != null && alt.length() > 0 ? alt : "文件");
        }
        att.mimeType = inferMimeType(att.filename, kind);
        return att;
    }

    private static void addUniqueMedia(List<Models.MediaAttachment> list, Models.MediaAttachment att) {
        if (list == null || att == null || att.url == null || att.url.length() == 0) {
            return;
        }
        for (int i = 0; i < list.size(); i++) {
            if (att.url.equals(list.get(i).url)) {
                return;
            }
        }
        list.add(att);
    }

    private static boolean hasShellMeta(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\r' || c == '\n' || c == ';' || c == '&' || c == '|' || c == '<' || c == '>' || c == '`' || c == '$') {
                return true;
            }
        }
        return false;
    }

    private static boolean containsWhitespace(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (Character.isWhitespace(s.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static boolean looksLikeCommandInvocation(String s) {
        String lower = s.toLowerCase(Locale.US);
        if (lower.contains(" -") || lower.contains(" --")) {
            return true;
        }
        for (int i = 0; i < SCRIPT_EXTS.length; i++) {
            if (lower.contains(SCRIPT_EXTS[i])) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasPathTraversal(String s) {
        int end = s.indexOf('?');
        if (end < 0) {
            end = s.length();
        }
        int pos = 0;
        while (pos <= end) {
            int slash = s.indexOf('/', pos);
            if (slash < 0 || slash > end) {
                slash = end;
            }
            int segLen = slash - pos;
            if (segLen == 1 && s.charAt(pos) == '.') {
                return true;
            }
            if (segLen == 2 && s.charAt(pos) == '.' && s.charAt(pos + 1) == '.') {
                return true;
            }
            if (slash >= end) {
                break;
            }
            pos = slash + 1;
        }
        return false;
    }

    private static String extractBasename(String urlOrPath, String fallback) {
        if (urlOrPath == null || urlOrPath.length() == 0) {
            return fallback;
        }
        String clean = urlOrPath;
        int q = clean.indexOf('?');
        if (q >= 0) {
            clean = clean.substring(0, q);
        }
        int hash = clean.indexOf('#');
        if (hash >= 0) {
            clean = clean.substring(0, hash);
        }
        int slash = clean.lastIndexOf('/');
        String base = (slash >= 0 && slash + 1 < clean.length()) ? clean.substring(slash + 1) : clean;
        return base.length() > 0 ? base : fallback;
    }

    private static String extractValidExtension(String filename) {
        if (filename == null || filename.length() < 3) {
            return "";
        }
        int dot = filename.lastIndexOf('.');
        if (dot <= 0 || dot >= filename.length() - 1) {
            return "";
        }
        String ext = filename.substring(dot + 1).toLowerCase(Locale.US);
        if (ext.length() == 0 || ext.length() > 10) {
            return "";
        }
        char first = ext.charAt(0);
        if (first < 'a' || first > 'z') {
            return "";
        }
        for (int i = 1; i < ext.length(); i++) {
            char c = ext.charAt(i);
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) {
                return "";
            }
        }
        return ext;
    }

    private static String classifyExtensionKind(String urlOrPath) {
        String base = extractBasename(urlOrPath, "");
        String ext = extractValidExtension(base);
        return classifyExtension(ext);
    }

    private static String classifyExtension(String ext) {
        if (ext == null || ext.length() == 0) {
            return "";
        }
        if ("png".equals(ext) || "jpg".equals(ext) || "jpeg".equals(ext) || "gif".equals(ext)
                || "webp".equals(ext) || "bmp".equals(ext) || "avif".equals(ext)) {
            return "image";
        }
        if ("mp4".equals(ext) || "webm".equals(ext) || "mov".equals(ext) || "mkv".equals(ext) || "m4v".equals(ext)) {
            return "video";
        }
        if ("mp3".equals(ext) || "wav".equals(ext) || "ogg".equals(ext) || "oga".equals(ext)
                || "m4a".equals(ext) || "flac".equals(ext) || "aac".equals(ext)) {
            return "audio";
        }
        return "file";
    }

    private static String inferMimeType(String filename, String kind) {
        String ext = extractValidExtension(filename);
        if ("png".equals(ext)) return "image/png";
        if ("jpg".equals(ext) || "jpeg".equals(ext)) return "image/jpeg";
        if ("gif".equals(ext)) return "image/gif";
        if ("webp".equals(ext)) return "image/webp";
        if ("mp4".equals(ext) || "m4v".equals(ext)) return "video/mp4";
        if ("mov".equals(ext)) return "video/quicktime";
        if ("webm".equals(ext)) return "video/webm";
        if ("mp3".equals(ext)) return "audio/mpeg";
        if ("wav".equals(ext)) return "audio/wav";
        if ("m4a".equals(ext)) return "audio/mp4";
        if ("ogg".equals(ext) || "oga".equals(ext)) return "audio/ogg";
        if ("pdf".equals(ext)) return "application/pdf";
        if ("docx".equals(ext)) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        if ("xlsx".equals(ext)) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        if ("pptx".equals(ext)) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        if ("zip".equals(ext)) return "application/zip";
        if ("csv".equals(ext)) return "text/csv";
        if ("md".equals(ext)) return "text/markdown";
        if ("txt".equals(ext)) return "text/plain";
        if ("html".equals(ext)) return "text/html";
        if ("json".equals(ext)) return "application/json";
        if ("image".equals(kind)) return "image/*";
        if ("video".equals(kind)) return "video/*";
        if ("audio".equals(kind)) return "audio/*";
        return "application/octet-stream";
    }

    private static int parseHeadingLevel(String trimmed) {
        int count = 0;
        while (count < trimmed.length() && trimmed.charAt(count) == '#') {
            count++;
        }
        if (count >= 1 && count <= 6 && count < trimmed.length() && trimmed.charAt(count) == ' ') {
            return count > 3 ? 3 : count;
        }
        return 0;
    }

    private static boolean isHorizontalRule(String trimmed) {
        if (trimmed.length() < 3) {
            return false;
        }
        char c = trimmed.charAt(0);
        if (c != '-' && c != '*' && c != '_') {
            return false;
        }
        int count = 0;
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (ch == c) {
                count++;
            } else if (ch != ' ') {
                return false;
            }
        }
        return count >= 3;
    }

    public static String normalizeUiCardType(String rawType) {
        if (rawType == null) {
            return "";
        }
        String t = rawType.trim().toLowerCase(Locale.US);
        if ("browser_takeover".equals(t)
                || "browser_login".equals(t)
                || "live_browser".equals(t)
                || "takeover".equals(t)
                || "browser-handoff".equals(t)
                || "browserhandoff".equals(t)) {
            return "browser_handoff";
        }
        return t;
    }

    /**
     * Cleanly formats LaTeX math expressions (greek letters, operators, fractions,
     * square roots, superscripts/subscripts) without regex overhead.
     */
    public static String formatMathExpression(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        if (s.length() == 0) {
            return "";
        }
        StringBuilder out = new StringBuilder(s.length() + 16);
        int i = 0;
        int n = s.length();
        while (i < n) {
            char c = s.charAt(i);
            if (c == '\\' && i + 1 < n) {
                char next = s.charAt(i + 1);
                if (next == '\\') {
                    out.append('\n');
                    i += 2;
                    continue;
                }
                if (next == ',' || next == ';' || next == ':' || next == ' ') {
                    out.append(' ');
                    i += 2;
                    continue;
                }
                if (next == '!') {
                    i += 2;
                    continue;
                }
                if (next == '{' || next == '}' || next == '%' || next == '$' || next == '_') {
                    out.append(next);
                    i += 2;
                    continue;
                }
                int cmdStart = i + 1;
                int cmdEnd = cmdStart;
                while (cmdEnd < n) {
                    char ch = s.charAt(cmdEnd);
                    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
                        cmdEnd++;
                    } else {
                        break;
                    }
                }
                if (cmdEnd > cmdStart) {
                    String cmd = s.substring(cmdStart, cmdEnd);
                    if ("frac".equals(cmd) || "dfrac".equals(cmd) || "tfrac".equals(cmd)) {
                        int[] numRange = extractBraceGroup(s, cmdEnd);
                        if (numRange != null) {
                            int[] denRange = extractBraceGroup(s, numRange[1]);
                            if (denRange != null) {
                                String num = formatMathExpression(s.substring(numRange[0] + 1, numRange[1] - 1));
                                String den = formatMathExpression(s.substring(denRange[0] + 1, denRange[1] - 1));
                                out.append(needsMathParens(num) ? ("(" + num + ")") : num)
                                        .append(" / ")
                                        .append(needsMathParens(den) ? ("(" + den + ")") : den);
                                i = denRange[1];
                                continue;
                            }
                        }
                    }
                    if ("sqrt".equals(cmd)) {
                        int[] argRange = extractBraceGroup(s, cmdEnd);
                        if (argRange != null) {
                            String inner = formatMathExpression(s.substring(argRange[0] + 1, argRange[1] - 1));
                            out.append("√(").append(inner).append(')');
                            i = argRange[1];
                            continue;
                        }
                        out.append('√');
                        i = cmdEnd;
                        continue;
                    }
                    if ("text".equals(cmd) || "mathrm".equals(cmd) || "mathbf".equals(cmd)
                            || "mathit".equals(cmd) || "operatorname".equals(cmd) || "boldsymbol".equals(cmd)) {
                        int[] argRange = extractBraceGroup(s, cmdEnd);
                        if (argRange != null) {
                            out.append(s.substring(argRange[0] + 1, argRange[1] - 1));
                            i = argRange[1];
                            continue;
                        }
                    }
                    if ("left".equals(cmd) || "right".equals(cmd) || "displaystyle".equals(cmd)
                            || "limits".equals(cmd) || "nolimits".equals(cmd)) {
                        i = cmdEnd;
                        continue;
                    }
                    String sym = mapLatexSymbol(cmd);
                    if (sym != null) {
                        out.append(sym);
                        i = cmdEnd;
                        continue;
                    }
                    out.append(cmd);
                    i = cmdEnd;
                    continue;
                }
            }
            if ((c == '^' || c == '_') && i + 1 < n) {
                boolean isSup = (c == '^');
                int[] grp = extractBraceGroup(s, i + 1);
                if (grp != null && grp[0] == i + 1) {
                    String inner = formatMathExpression(s.substring(grp[0] + 1, grp[1] - 1));
                    String converted = convertMathScript(inner, isSup);
                    if (converted != null) {
                        out.append(converted);
                    } else {
                        out.append(c).append('(').append(inner).append(')');
                    }
                    i = grp[1];
                    continue;
                }
                char single = s.charAt(i + 1);
                String converted = convertMathScript(String.valueOf(single), isSup);
                if (converted != null) {
                    out.append(converted);
                    i += 2;
                    continue;
                }
            }
            if (c == '{' || c == '}') {
                i++;
                continue;
            }
            out.append(c);
            i++;
        }
        return collapseMathSpaces(out.toString());
    }

    private static int[] extractBraceGroup(String s, int from) {
        int n = s.length();
        int p = from;
        while (p < n && s.charAt(p) == ' ') {
            p++;
        }
        if (p >= n || s.charAt(p) != '{') {
            return null;
        }
        int depth = 0;
        for (int i = p; i < n; i++) {
            char ch = s.charAt(i);
            if (ch == '\\' && i + 1 < n) {
                i++;
                continue;
            }
            if (ch == '{') {
                depth++;
            } else if (ch == '}') {
                depth--;
                if (depth == 0) {
                    return new int[] { p, i + 1 };
                }
            }
        }
        return null;
    }

    private static boolean needsMathParens(String expr) {
        for (int i = 0; i < expr.length(); i++) {
            char c = expr.charAt(i);
            if (c == '+' || c == '-' || c == ' ' || c == '/') {
                return true;
            }
        }
        return false;
    }

    private static String convertMathScript(String text, boolean superscript) {
        if (text == null || text.length() == 0) {
            return null;
        }
        StringBuilder sb = new StringBuilder(text.length());
        for (int i = 0; i < text.length(); i++) {
            char mapped = superscript ? toSuperscriptChar(text.charAt(i)) : toSubscriptChar(text.charAt(i));
            if (mapped == 0) {
                return null;
            }
            sb.append(mapped);
        }
        return sb.toString();
    }

    private static char toSuperscriptChar(char c) {
        switch (c) {
            case '0': return '⁰';
            case '1': return '¹';
            case '2': return '²';
            case '3': return '³';
            case '4': return '⁴';
            case '5': return '⁵';
            case '6': return '⁶';
            case '7': return '⁷';
            case '8': return '⁸';
            case '9': return '⁹';
            case '+': return '⁺';
            case '-': return '⁻';
            case '=': return '⁼';
            case '(': return '⁽';
            case ')': return '⁾';
            case 'n': return 'ⁿ';
            case 'i': return 'ⁱ';
            default: return 0;
        }
    }

    private static char toSubscriptChar(char c) {
        switch (c) {
            case '0': return '₀';
            case '1': return '₁';
            case '2': return '₂';
            case '3': return '₃';
            case '4': return '₄';
            case '5': return '₅';
            case '6': return '₆';
            case '7': return '₇';
            case '8': return '₈';
            case '9': return '₉';
            case '+': return '₊';
            case '-': return '₋';
            case '=': return '₌';
            case '(': return '₍';
            case ')': return '₎';
            case 'a': return 'ₐ';
            case 'e': return 'ₑ';
            case 'i': return 'ᵢ';
            case 'j': return 'ⱼ';
            case 'k': return 'ₖ';
            case 'm': return 'ₘ';
            case 'n': return 'ₙ';
            case 'o': return 'ₒ';
            case 'p': return 'ₚ';
            case 'r': return 'ᵣ';
            case 's': return 'ₛ';
            case 't': return 'ₜ';
            case 'x': return 'ₓ';
            default: return 0;
        }
    }

    private static String mapLatexSymbol(String cmd) {
        switch (cmd) {
            case "alpha": return "α";
            case "beta": return "β";
            case "gamma": return "γ";
            case "delta": return "δ";
            case "epsilon":
            case "varepsilon": return "ε";
            case "zeta": return "ζ";
            case "eta": return "η";
            case "theta":
            case "vartheta": return "θ";
            case "iota": return "ι";
            case "kappa": return "κ";
            case "lambda": return "λ";
            case "mu": return "μ";
            case "nu": return "ν";
            case "xi": return "ξ";
            case "pi": return "π";
            case "rho": return "ρ";
            case "sigma": return "σ";
            case "tau": return "τ";
            case "phi":
            case "varphi": return "φ";
            case "chi": return "χ";
            case "psi": return "ψ";
            case "omega": return "ω";
            case "Gamma": return "Γ";
            case "Delta": return "Δ";
            case "Theta": return "Θ";
            case "Lambda": return "Λ";
            case "Pi": return "Π";
            case "Sigma": return "Σ";
            case "Phi": return "Φ";
            case "Psi": return "Ψ";
            case "Omega": return "Ω";
            case "le":
            case "leq": return " ≤ ";
            case "ge":
            case "geq": return " ≥ ";
            case "ne":
            case "neq": return " ≠ ";
            case "approx": return " ≈ ";
            case "equiv": return " ≡ ";
            case "sim": return " ∼ ";
            case "times": return " × ";
            case "cdot": return " · ";
            case "div": return " ÷ ";
            case "pm": return " ± ";
            case "mp": return " ∓ ";
            case "to":
            case "rightarrow": return " → ";
            case "leftarrow": return " ← ";
            case "leftrightarrow": return " ↔ ";
            case "Rightarrow": return " ⇒ ";
            case "Leftarrow": return " ⇐ ";
            case "Leftrightarrow": return " ⇔ ";
            case "infty": return "∞";
            case "sum": return "∑";
            case "prod": return "∏";
            case "int": return "∫";
            case "partial": return "∂";
            case "nabla": return "∇";
            case "in": return " ∈ ";
            case "notin": return " ∉ ";
            case "subset": return " ⊂ ";
            case "subseteq": return " ⊆ ";
            case "cup": return " ∪ ";
            case "cap": return " ∩ ";
            case "forall": return "∀";
            case "exists": return "∃";
            case "emptyset": return "∅";
            case "dots":
            case "ldots":
            case "cdots": return "…";
            case "quad": return "  ";
            case "qquad": return "    ";
            default: return null;
        }
    }

    private static String collapseMathSpaces(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        boolean prevSpace = false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == ' ' || c == '\t') {
                if (!prevSpace) {
                    sb.append(' ');
                    prevSpace = true;
                }
            } else {
                sb.append(c);
                prevSpace = false;
            }
        }
        return sb.toString().trim();
    }

    private static final class ListItemMatch {
        final String text;
        final boolean ordered;
        final int number;
        final int level;

        ListItemMatch(String text, boolean ordered, int number, int level) {
            this.text = text;
            this.ordered = ordered;
            this.number = number;
            this.level = level;
        }
    }

    private static ListItemMatch parseListItem(String line) {
        if (line == null) {
            return null;
        }
        int indent = 0;
        int visualIndent = 0;
        int n = line.length();
        while (indent < n && visualIndent < 8) {
            char ch = line.charAt(indent);
            if (ch == ' ') {
                indent++;
                visualIndent++;
            } else if (ch == '\t') {
                indent++;
                visualIndent += 4;
            } else {
                break;
            }
        }
        if (indent >= n) {
            return null;
        }
        int level = visualIndent >= 2 ? 1 : 0;
        char first = line.charAt(indent);
        if ((first == '-' || first == '*' || first == '+')
                && indent + 1 < n
                && line.charAt(indent + 1) == ' ') {
            return new ListItemMatch(line.substring(indent + 2).trim(), false, 1, level);
        }
        if (first >= '0' && first <= '9') {
            int p = indent;
            while (p < n && line.charAt(p) >= '0' && line.charAt(p) <= '9') {
                p++;
            }
            if (p > indent && p + 1 < n
                    && (line.charAt(p) == '.' || line.charAt(p) == ')')
                    && line.charAt(p + 1) == ' ') {
                int num = 1;
                try {
                    num = Integer.parseInt(line.substring(indent, p));
                } catch (NumberFormatException ignored) {
                    num = 1;
                }
                return new ListItemMatch(line.substring(p + 2).trim(), true, num, level);
            }
        }
        return null;
    }

    private static List<String> matchTableHeaderAndSeparator(String headerLine, String sepLine) {
        if (headerLine == null || sepLine == null) {
            return null;
        }
        if (headerLine.indexOf('|') < 0 || sepLine.indexOf('|') < 0 || sepLine.indexOf('-') < 0) {
            return null;
        }
        List<String> headers = splitTableRow(headerLine);
        List<String> seps = splitTableRow(sepLine);
        if (headers.isEmpty() || seps.isEmpty() || headers.size() != seps.size()) {
            return null;
        }
        for (int i = 0; i < seps.size(); i++) {
            if (!isTableDelimiterCell(seps.get(i))) {
                return null;
            }
        }
        return headers;
    }

    private static boolean isTableDelimiterCell(String cell) {
        if (cell == null) {
            return false;
        }
        String s = cell.trim();
        if (s.length() == 0) {
            return false;
        }
        int start = 0;
        int end = s.length();
        if (s.charAt(start) == ':') {
            start++;
        }
        if (end > start && s.charAt(end - 1) == ':') {
            end--;
        }
        if (end <= start) {
            return false;
        }
        for (int i = start; i < end; i++) {
            if (s.charAt(i) != '-') {
                return false;
            }
        }
        return true;
    }

    private static List<String> splitTableRow(String line) {
        List<String> cells = new ArrayList<String>();
        if (line == null) {
            return cells;
        }
        String trimmed = line.trim();
        if (trimmed.length() == 0) {
            return cells;
        }
        int start = 0;
        int end = trimmed.length();
        if (trimmed.charAt(start) == '|') {
            start++;
        }
        if (end > start && trimmed.charAt(end - 1) == '|') {
            int backslashes = 0;
            int k = end - 2;
            while (k >= start && trimmed.charAt(k) == '\\') {
                backslashes++;
                k--;
            }
            if ((backslashes & 1) == 0) {
                end--;
            }
        }
        StringBuilder current = new StringBuilder();
        for (int i = start; i < end; i++) {
            char c = trimmed.charAt(i);
            if (c == '\\' && i + 1 < end && trimmed.charAt(i + 1) == '|') {
                current.append('|');
                i++;
            } else if (c == '|') {
                cells.add(current.toString().trim());
                current.setLength(0);
            } else {
                current.append(c);
            }
        }
        cells.add(current.toString().trim());
        return cells;
    }

    private static void appendTableFallbackRow(StringBuilder sb, List<String> cells) {
        if (sb.length() > 0) {
            sb.append('\n');
        }
        for (int i = 0; i < cells.size(); i++) {
            if (i > 0) {
                sb.append(" | ");
            }
            sb.append(cells.get(i));
        }
    }

    private static final class StickyFenceMatch {
        final int prefixEnd;
        final int len;
        final String lang;

        StickyFenceMatch(int prefixEnd, int len, String lang) {
            this.prefixEnd = prefixEnd;
            this.len = len;
            this.lang = lang;
        }
    }

    private static StickyFenceMatch parseStickySpecialFence(String line) {
        if (line == null || line.length() < 6) {
            return null;
        }
        int end = line.length();
        while (end > 0 && (line.charAt(end - 1) == ' ' || line.charAt(end - 1) == '\t')) {
            end--;
        }
        if (end < 6) {
            return null;
        }
        char lastCh = line.charAt(end - 1);
        if (lastCh != 'i' && lastCh != 'I'
                && lastCh != 's' && lastCh != 'S'
                && lastCh != 't' && lastCh != 'T') {
            return null;
        }
        int langEnd = end;
        int langStart = langEnd;
        while (langStart > 0) {
            char c = line.charAt(langStart - 1);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
                langStart--;
            } else {
                break;
            }
        }
        if (langStart == langEnd) {
            return null;
        }
        String lang = line.substring(langStart, langEnd);
        String langLower = lang.toLowerCase(Locale.US);
        if (!isSpecialFenceLang(langLower)) {
            return null;
        }
        int tickEnd = langStart;
        int tickStart = tickEnd;
        while (tickStart > 0 && line.charAt(tickStart - 1) == '`') {
            tickStart--;
        }
        int tickLen = tickEnd - tickStart;
        if (tickLen < 3 || tickStart <= 0) {
            return null;
        }
        return new StickyFenceMatch(tickStart, tickLen, lang);
    }

    private static final class FenceHeader {
        final char ch;
        final int len;
        final String lang;

        FenceHeader(char ch, int len, String lang) {
            this.ch = ch;
            this.len = len;
            this.lang = lang;
        }
    }

    private static FenceHeader parseFenceOpen(String line) {
        if (line == null) {
            return null;
        }
        int i = 0;
        while (i < line.length() && i < 3 && line.charAt(i) == ' ') {
            i++;
        }
        if (i >= line.length()) {
            return null;
        }
        char ch = line.charAt(i);
        if (ch != '`' && ch != '~') {
            return null;
        }
        int start = i;
        while (i < line.length() && line.charAt(i) == ch) {
            i++;
        }
        int len = i - start;
        if (len < 3) {
            return null;
        }
        String rest = line.substring(i).trim();
        if (ch == '`' && rest.indexOf('`') >= 0) {
            return null;
        }
        // Take first token as language
        String lang = rest;
        int spaceIdx = rest.indexOf(' ');
        if (spaceIdx >= 0) {
            lang = rest.substring(0, spaceIdx);
        }
        return new FenceHeader(ch, len, lang);
    }

    private static boolean isFenceClose(String line, char fenceChar, int minLen) {
        if (line == null) {
            return false;
        }
        int i = 0;
        while (i < line.length() && i < 3 && line.charAt(i) == ' ') {
            i++;
        }
        int count = 0;
        while (i < line.length() && line.charAt(i) == fenceChar) {
            count++;
            i++;
        }
        if (count < minLen) {
            return false;
        }
        while (i < line.length()) {
            char c = line.charAt(i);
            if (c != ' ' && c != '\t') {
                return false;
            }
            i++;
        }
        return true;
    }

    private static void appendLine(StringBuilder sb, String line) {
        if (sb.length() > 0) {
            sb.append('\n');
        }
        sb.append(line);
    }

    private static String trimBlankEdges(String s) {
        if (s == null || s.length() == 0) {
            return "";
        }
        int start = 0;
        int end = s.length();
        while (start < end && (s.charAt(start) == '\n' || s.charAt(start) == '\r')) {
            start++;
        }
        while (end > start && (s.charAt(end - 1) == '\n' || s.charAt(end - 1) == '\r')) {
            end--;
        }
        return s.substring(start, end);
    }
}
