package com.clarvy.android.model;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class Models {

    private Models() {
    }

    public static class UserProfile {
        public String id = "";
        public String email = "";
        public String role = "";
        public String displayName = "";
        public String avatarUrl = "";
        public String credits = "";
        public String walletCredits = "";
        public String periodCredits = "";
        public boolean emailVerified = false;
        public boolean studioAvailable = false;

        public UserProfile() {
        }
    }

    public static class AuthTokens {
        public String accessToken = "";
        public String refreshToken = "";
        public long accessExp = 0L;
        public long refreshExp = 0L;

        public AuthTokens() {
        }
    }

    public static class ServerPreset {
        public String name = "";
        public String baseUrl = "";

        public ServerPreset() {
        }

        public ServerPreset(String name, String baseUrl) {
            this.name = name != null ? name : "";
            this.baseUrl = baseUrl != null ? baseUrl : "";
        }

        public static List<ServerPreset> defaults() {
            List<ServerPreset> list = new ArrayList<ServerPreset>();
            list.add(new ServerPreset("从简默认服务", "https://38.55.252.217"));
            list.add(new ServerPreset("从简商业版", "https://congjianai.com"));
            return list;
        }
    }

    public static class PublicConfig {
        public boolean turnstileBypass = false;
        public boolean allowRegistration = false;
        public boolean featureAssistantMode = false;
        public boolean featureSessionGoals = false;

        public PublicConfig() {
        }
    }

    public static class HealthResult {
        public boolean ok = false;
        public long latencyMs = 0L;
        public String detail = "";

        public HealthResult() {
        }
    }

    public static class ChatProject {
        public String id = "";
        public String name = "";
        public String instructions = "";
        public String color = "";
        public int sessionCount = 0;
        public long updatedAt = 0L;
        public boolean archived = false;
        public boolean pinned = false;

        public ChatProject() {
        }
    }

    public static class SessionMeta {
        public String id = "";
        public String agentId = "";
        public String title = "";
        public String modelId = "";
        public String projectId = "";
        public String runState = "";
        public String lastOutcome = "";
        public String lastErrorCode = "";
        public String lastMessagePreview = "";
        public boolean pinned = false;
        public boolean archived = false;
        public boolean unread = false;
        public long createdAt = 0L;
        public long lastAt = 0L;
        public long updatedAt = 0L;
        public int messageCount = 0;

        public SessionMeta() {
        }

        public String statusDotKind() {
            if ("running".equals(runState)) {
                return "running";
            }
            if ("crashed".equals(lastOutcome)
                    || "executed_error".equals(lastOutcome)
                    || "not_accepted".equals(lastOutcome)) {
                if (!("not_accepted".equals(lastOutcome) && TurnPresentation.waiting(lastErrorCode))
                        && !"SERVICE_RESTART".equalsIgnoreCase(lastErrorCode)
                        && !"ENGINE_RESTART".equalsIgnoreCase(lastErrorCode)) {
                    return "error";
                }
            }
            if (unread) {
                return "unread";
            }
            return "idle";
        }

        public String formatCompactAge() {
            long ts = lastAt > 0L ? lastAt : (updatedAt > 0L ? updatedAt : createdAt);
            return HumanCopy.formatChineseRelativeTime(ts);
        }
    }

    public static class MediaAttachment {
        public String kind = "";
        public String url = "";
        public String mimeType = "";
        public String filename = "";
        public long size = 0L;

        public MediaAttachment() {
        }
    }

    public static class ToolItem {
        public String blockId = "";
        public String toolName = "";
        public String summary = "";
        public String inputPreview = "";
        public String output = "";
        public String preview = "";
        public boolean isError = false;
        public boolean running = false;
        public long durationMs = 0L;

        public ToolItem() {
        }
    }

    public static class OptionItem {
        public String label = "";
        public String desc = "";

        public OptionItem() {
        }

        public OptionItem(String label, String desc) {
            this.label = label != null ? label : "";
            this.desc = desc != null ? desc : "";
        }
    }

    public static class OptionGroup {
        public String question = "";
        public boolean multi = false;
        public List<OptionItem> options = new ArrayList<OptionItem>();

        public OptionGroup() {
        }
    }

    public static class PermissionRequestItem {
        public String requestId = "";
        public String peerId = "";
        public String toolName = "";
        public String inputPreview = "";
        public String computerReason = "";
        public long expiresAt = 0L;
        public boolean approvalInvalid = false;
        public String behavior = "";
        public String settledReason = "";
        public boolean isAskUserQuestion = false;
        public boolean settled = false;
        public boolean serverSettled = false;
        public List<OptionGroup> questions = new ArrayList<OptionGroup>();
        public Map<String, String> selectedAnswers = new LinkedHashMap<String, String>();

        public PermissionRequestItem() {
        }
    }

    public static class ChatMessage {
        public String id = "";
        public String localKey = "";
        public String clientMessageId = "";
        public String role = "";
        public String text = "";
        public String rawText = "";
        public String thinkingText = "";
        public String status = "";
        public String errorCode = "";
        public String dispatchOutcome = "";
        public String errorTitle = "";
        public String errorMessage = "";
        public String nextSuggestion = "";
        public long ts = 0L;
        public long thinkingDurationMs = 0L;
        public boolean thinkingExpanded = false;
        public boolean streaming = false;
        public List<MediaAttachment> media = new ArrayList<MediaAttachment>();
        public List<ToolItem> tools = new ArrayList<ToolItem>();
        public List<OptionGroup> optionGroups = new ArrayList<OptionGroup>();
        public PermissionRequestItem permission = null;

        public ChatMessage() {
        }
    }

    public static class ModelInfo {
        public String id = "";
        public String displayName = "";
        public String engine = "";
        public List<String> supportedEfforts = new ArrayList<String>();
        public int contextWindow = 0;
        public boolean supportsVision = false;
        public boolean degraded = false;
        public boolean locked = false;
        public double costX = 1.0;
        public String promoLabel = "";
        public String minPlanName = "";

        public ModelInfo() {
        }

        public boolean supportsEffort() {
            if (supportedEfforts == null || supportedEfforts.isEmpty()) {
                return false;
            }
            for (int i = 0; i < supportedEfforts.size(); i++) {
                String e = supportedEfforts.get(i);
                if (e != null && !e.trim().isEmpty()) {
                    return true;
                }
            }
            return false;
        }

        public static boolean modelSupportsEffort(List<ModelInfo> models, String modelId) {
            if (models == null || models.isEmpty()) {
                return false;
            }
            if (modelId != null && !modelId.trim().isEmpty()) {
                String trimmed = modelId.trim();
                for (int i = 0; i < models.size(); i++) {
                    ModelInfo m = models.get(i);
                    if (m != null && trimmed.equals(m.id)) {
                        return m.supportsEffort();
                    }
                }
            }
            ModelInfo first = models.get(0);
            return first != null && first.supportsEffort();
        }
    }

    public static class AgentInfo {
        public String id = "";
        public String name = "";
        public String model = "";
        public String description = "";

        public AgentInfo() {
        }
    }

    public static class BoardProject {
        public String id = "";
        public String key = "";
        public String name = "";
        public String description = "";

        public BoardProject() {
        }
    }

    public static class BoardTicket {
        public String id = "";
        public String identifier = "";
        public String projectId = "";
        public String type = "";
        public String title = "";
        public String body = "";
        public String priority = "";
        public String status = "";
        public String stageId = "";
        public String assignee = "";
        public int version = 0;
        public long updatedAt = 0L;

        public BoardTicket() {
        }
    }

    public static class PendingDecision {
        public String id = "";
        public String source = "";
        public String sourceId = "";
        public String sessionId = "";
        public String title = "";
        public String summary = "";
        public String detail = "";
        public String riskLevel = "";
        public String status = "";
        public String targetId = "";
        public long createdAt = 0L;
        public long expiresAt = 0L;
        public List<String> allowedActions = new ArrayList<String>();

        public PendingDecision() {
        }
    }

    public static class CronJob {
        public String id = "";
        public String label = "";
        public String schedule = "";
        public String prompt = "";
        public String agent = "";
        public String deliver = "";
        public String model = "";
        public String effort = "";
        public boolean enabled = true;
        public boolean oneshot = false;
        public long nextRunAt = 0L;
        public long lastRunAt = 0L;
        public String lastStatus = "";

        public CronJob() {
        }
    }

    public static class WebSessionCookies {
        public boolean ok = false;
        public List<String> setCookies = new ArrayList<String>();

        public WebSessionCookies() {
        }
    }

    public static class MarkdownBlock {
        // "heading"|"paragraph"|"quote"|"list"|"code"|"math"|"hr"|"table"|"ui_card"|"openui"|"media"
        public String type = "paragraph";
        public int level = 0;
        public String language = "";
        public String text = "";
        public List<String> items = new ArrayList<String>();
        public List<Integer> itemLevels = new ArrayList<Integer>();
        public boolean ordered = false;
        public int startNumber = 1;
        public List<String> tableHeaders = new ArrayList<String>();
        public List<List<String>> tableRows = new ArrayList<List<String>>();
        public String uiType = "";
        public String uiPayloadJson = "";
        public String mediaKind = "";
        public String mediaUrl = "";
        public String mediaAlt = "";
        public String filename = "";
        public List<MediaAttachment> inlineMedia = new ArrayList<MediaAttachment>();

        public MarkdownBlock() {
        }
    }

    public static class SessionPage {
        public List<SessionMeta> sessions = new ArrayList<SessionMeta>();
        public long nextCursor = 0L;
        public boolean hasMore = false;

        public SessionPage() {
        }
    }

    public static class LiveUnitsResult {
        public List<ChatMessage> messages = new ArrayList<ChatMessage>();
        public List<PermissionRequestItem> permissionPrompts = new ArrayList<PermissionRequestItem>();
        public boolean openDispatch = false;
        public long resumeFrameSeq = 0L;

        public LiveUnitsResult() {
        }
    }
}
