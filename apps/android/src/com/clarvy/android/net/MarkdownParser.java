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
                    boolean handledSpecial = tryHandleSpecialFence(fenceLang, payload, result);
                    if (!handledSpecial) {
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
        return "options".equals(langLower) || "next".equals(langLower) || "ui".equals(langLower);
    }

    private static boolean tryHandleSpecialFence(String fenceLang, String payload, ParsedAssistant out) {
        String langLower = fenceLang != null ? fenceLang.toLowerCase(Locale.US) : "";
        String trimmed = payload != null ? payload.trim() : "";

        if ("options".equals(langLower)) {
            parseOptionsPayload(trimmed, out.optionGroups);
            return true;
        }
        if ("next".equals(langLower)) {
            String suggestion = parseNextPayload(trimmed);
            if (suggestion.length() > 0) {
                out.nextSuggestion = suggestion;
            }
            return true;
        }
        if ("ui".equals(langLower)) {
            if (trimmed.length() == 0) {
                return true;
            }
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
                    return true;
                }
                if ("options".equals(type)) {
                    parseOptionsJsonObject(obj, out.optionGroups);
                    return true;
                }
            } catch (Exception ignored) {
                // Fall through if malformed ui JSON
            }
            return false;
        }
        return false;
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
                idx++;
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
            String listItem = extractListItem(line);
            if (listItem != null) {
                flushParagraph(paragraph, blocks);
                Models.MarkdownBlock block = new Models.MarkdownBlock();
                block.type = "list";
                StringBuilder joined = new StringBuilder();
                while (idx < n) {
                    String item = extractListItem(proseLines.get(idx));
                    if (item == null) {
                        break;
                    }
                    block.items.add(item);
                    if (joined.length() > 0) {
                        joined.append('\n');
                    }
                    joined.append(item);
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

    private static String extractListItem(String line) {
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
            return line.substring(indent + 2).trim();
        }
        if (first >= '0' && first <= '9') {
            int p = indent;
            while (p < line.length() && line.charAt(p) >= '0' && line.charAt(p) <= '9') {
                p++;
            }
            if (p > indent && p + 1 < line.length()
                    && (line.charAt(p) == '.' || line.charAt(p) == ')')
                    && line.charAt(p + 1) == ' ') {
                return line.substring(p + 2).trim();
            }
        }
        return null;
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
