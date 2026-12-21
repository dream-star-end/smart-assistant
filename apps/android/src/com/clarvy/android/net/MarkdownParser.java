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

    private MarkdownParser() {
    }

    public static ParsedAssistant parse(String rawText) {
        ParsedAssistant result = new ParsedAssistant();
        if (rawText == null || rawText.length() == 0) {
            return result;
        }

        String normalized = rawText.replace("\r\n", "\n").replace("\r", "\n");
        String[] lines = normalized.split("\n", -1);

        StringBuilder cleaned = new StringBuilder();
        List<String> proseLines = new ArrayList<String>();

        boolean inFence = false;
        char fenceChar = '`';
        int fenceLen = 3;
        String fenceLang = "";
        StringBuilder fenceBody = new StringBuilder();
        String fenceOpenLine = "";

        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (!inFence) {
                FenceHeader header = parseFenceOpen(line);
                if (header != null) {
                    flushProse(proseLines, result.blocks);
                    inFence = true;
                    fenceChar = header.ch;
                    fenceLen = header.len;
                    fenceLang = header.lang;
                    fenceOpenLine = line;
                    fenceBody.setLength(0);
                    continue;
                }
                proseLines.add(line);
                appendLine(cleaned, line);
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
                } else {
                    if (fenceBody.length() > 0) {
                        fenceBody.append('\n');
                    }
                    fenceBody.append(line);
                }
            }
        }

        if (inFence) {
            // Unclosed streaming fence: suppress special metadata blocks until complete,
            // but render regular code blocks immediately so streaming code displays cleanly.
            String langLower = fenceLang.toLowerCase(Locale.US);
            if (!isSpecialFenceLang(langLower)) {
                String payload = fenceBody.toString();
                Models.MarkdownBlock codeBlock = new Models.MarkdownBlock();
                codeBlock.type = "code";
                codeBlock.language = fenceLang;
                codeBlock.text = payload;
                result.blocks.add(codeBlock);

                appendLine(cleaned, fenceOpenLine);
                if (payload.length() > 0) {
                    appendLine(cleaned, payload);
                }
            }
        } else {
            flushProse(proseLines, result.blocks);
        }

        result.cleanedMarkdown = trimBlankEdges(cleaned.toString());
        return result;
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
                if ("next".equals(type)) {
                    String text = obj.optString("text", "").trim();
                    if (text.length() == 0) {
                        text = obj.optString("prompt", "").trim();
                    }
                    if (text.length() > 0) {
                        out.nextSuggestion = text;
                    }
                    return FENCE_HANDLED_STRIP;
                }
                if ("options".equals(type)) {
                    parseOptionsJsonObject(obj, out.optionGroups);
                    return FENCE_HANDLED_STRIP;
                }
                uiType = type;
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

    private static String parseNextPayload(String trimmed) {
        if (trimmed.length() == 0) {
            return "";
        }
        if (trimmed.startsWith("{")) {
            try {
                JSONObject obj = new JSONObject(trimmed);
                String text = obj.optString("text", "").trim();
                if (text.length() > 0) {
                    return text;
                }
                String prompt = obj.optString("prompt", "").trim();
                if (prompt.length() > 0) {
                    return prompt;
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
        int idx = 0;
        int n = proseLines.size();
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
            if (idx + 1 < n && isTableHeaderAndSeparator(line, proseLines.get(idx + 1))) {
                flushParagraph(paragraph, blocks);
                List<String> headers = splitTableRow(line);
                int colCount = headers.size();
                Models.MarkdownBlock tableBlock = new Models.MarkdownBlock();
                tableBlock.type = "table";
                tableBlock.tableHeaders.addAll(headers);
                StringBuilder fallbackText = new StringBuilder();
                appendTableFallbackRow(fallbackText, headers);
                idx += 2;
                while (idx < n) {
                    String rowLine = proseLines.get(idx);
                    String rowTrim = rowLine.trim();
                    if (rowTrim.length() == 0
                            || rowTrim.indexOf('|') < 0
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

            // List (unordered or ordered)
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
                    if (item == null || item.ordered != block.ordered) {
                        break;
                    }
                    block.items.add(item.text);
                    if (joined.length() > 0) {
                        joined.append('\n');
                    }
                    joined.append(item.text);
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
        block.text = text;
        blocks.add(block);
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

    private static final class ListItemMatch {
        final String text;
        final boolean ordered;
        final int number;

        ListItemMatch(String text, boolean ordered, int number) {
            this.text = text;
            this.ordered = ordered;
            this.number = number;
        }
    }

    private static ListItemMatch parseListItem(String line) {
        if (line == null) {
            return null;
        }
        int indent = 0;
        while (indent < line.length() && indent < 4 && line.charAt(indent) == ' ') {
            indent++;
        }
        if (indent >= line.length()) {
            return null;
        }
        char first = line.charAt(indent);
        if ((first == '-' || first == '*' || first == '+')
                && indent + 1 < line.length()
                && line.charAt(indent + 1) == ' ') {
            return new ListItemMatch(line.substring(indent + 2).trim(), false, 1);
        }
        if (first >= '0' && first <= '9') {
            int p = indent;
            while (p < line.length() && line.charAt(p) >= '0' && line.charAt(p) <= '9') {
                p++;
            }
            if (p > indent && p + 1 < line.length()
                    && (line.charAt(p) == '.' || line.charAt(p) == ')')
                    && line.charAt(p + 1) == ' ') {
                int num = 1;
                try {
                    num = Integer.parseInt(line.substring(indent, p));
                } catch (NumberFormatException ignored) {
                    num = 1;
                }
                return new ListItemMatch(line.substring(p + 2).trim(), true, num);
            }
        }
        return null;
    }

    private static boolean isTableHeaderAndSeparator(String headerLine, String sepLine) {
        if (headerLine == null || sepLine == null) {
            return false;
        }
        String hTrim = headerLine.trim();
        String sTrim = sepLine.trim();
        if (hTrim.indexOf('|') < 0 || sTrim.indexOf('|') < 0 || sTrim.indexOf('-') < 0) {
            return false;
        }
        List<String> headers = splitTableRow(headerLine);
        List<String> seps = splitTableRow(sepLine);
        if (headers.isEmpty() || seps.isEmpty() || headers.size() != seps.size()) {
            return false;
        }
        for (int i = 0; i < seps.size(); i++) {
            if (!isTableDelimiterCell(seps.get(i))) {
                return false;
            }
        }
        return true;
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
