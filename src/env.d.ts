declare global {
    namespace NodeJS {
        interface ProcessEnv {
            /** 'compose' tells load-env.ts that Docker Compose already supplied the environment; skips reading .env */
            K_ON_BOT_ENV_SOURCE?: string
            /** Explicit dotenv file path for local host runs (ignored when K_ON_BOT_ENV_SOURCE=compose) */
            K_ON_BOT_ENV_FILE?: string
            BOT_TOKEN?: string
            BOT_USER_ID?: string
            BOT_NAME?: string
            BOT_USER_NAME?: string
            TZ?: string
            OPENAI_API_KEY?: string
            OPENAI_API_URL?: string
            ANTHROPIC_API_KEY?: string
            ANTHROPIC_API_URL?: string
            SYSTEM_PROMPT?: string
            SYSTEM_PROMPT_FILE?: string
            GOOGLE_CLOUD_LOCATION?: string
            GOOGLE_CLOUD_PROJECT?: string
            GOOGLE_GENAI_USE_VERTEXAI?: string
            GEMINI_API_KEY?: string
            GEMINI_API_URL?: string
            /** Dedicated Gemini key/URL for image generation */
            GEMINI_IMAGE_API_KEY?: string
            GEMINI_IMAGE_API_URL?: string
            /** Second hub key bound to Vertex-type channels, used for gs:// media */
            GEMINI_LARGE_MEDIA_API_KEY?: string
            /** Origin-side base URL for gs:// media (no CDN 100s cut-off) */
            GEMINI_LARGE_MEDIA_API_URL?: string
            /** Hub routing (config/tuning.ts): own-Vertex fallback switch (0/false/no/off disables) */
            GEMINI_VERTEX_FALLBACK?: string
            /** Secondary Hub key tried before own Vertex on Round 1 (and its base URL) */
            GEMINI_HUB_SECONDARY_API_KEY?: string
            GEMINI_HUB_SECONDARY_API_URL?: string
            GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS?: string
            GEMINI_GROUNDING_PROXY_MODEL?: string
            GEMINI_GROUNDING_PROXY_TIMEOUT_MS?: string
            /** Hub attempt timeouts (ms): chat first chunk, image request, gs:// first chunk */
            GEMINI_PROXY_FIRST_CHUNK_TIMEOUT_MS?: string
            GEMINI_IMAGE_PROXY_TIMEOUT_MS?: string
            GEMINI_LARGE_MEDIA_PROXY_TIMEOUT_MS?: string
            /** Wait (ms) before the one Hub retry */
            GEMINI_PROXY_RETRY_DELAY_MS?: string
            GEMINI_PROXY_MAX_RETRIES?: string
            GEMINI_HUB_SECONDARY_MAX_RETRIES?: string
            HUB_AUDIT_ADMIN_URL?: string
            HUB_AUDIT_PROJECT_ID?: string
            HUB_AUDIT_TARGET_API_KEY_ID?: string
            HUB_AUDIT_MODEL_ID?: string
            HUB_AUDIT_STATE_PATH?: string
            HUB_AUDIT_INTERVAL_MS?: string
            HUB_AUDIT_ALERT_THRESHOLD?: string
            HUB_AUDIT_ALERT_WINDOW_MS?: string
            HUB_AUDIT_ALERT_COOLDOWN_MS?: string
            /** Hub circuit breaker: consecutive failures to open, cooldown (ms) before a probe */
            GEMINI_HUB_CB_FAILURE_THRESHOLD?: string
            GEMINI_HUB_CB_COOLDOWN_MS?: string
            /** Price multipliers of the Hub lanes against list prices, frozen per row when it is written */
            GEMINI_HUB_COST_MULTIPLIER?: string
            GEMINI_HUB_SECONDARY_COST_MULTIPLIER?: string
            /** Price multiplier of the dedicated image endpoint (GEMINI_IMAGE_API_URL); default 1 (config/lane-cost-class.ts) */
            GEMINI_IMAGE_COST_MULTIPLIER?: string
            /** Image models straight to own Vertex (1/true) when no image endpoint is set */
            GEMINI_IMAGE_USE_VERTEX?: string
            /** Retry budget of the own-Vertex fallback for image models */
            GEMINI_IMAGE_VERTEX_FALLBACK_MAX_RETRIES?: string
            /** Default Gemini thinking effort when the chat has no setting */
            GEMINI_DEFAULT_THINKING_EFFORT?: string
            /** Legacy Hub image compression knobs (read by the model-image derivative as fallbacks) */
            GEMINI_HUB_COMPRESS_IMAGES?: string
            GEMINI_HUB_IMAGE_MAX_SIDE?: string
            GEMINI_HUB_IMAGE_QUALITY?: string
            GEMINI_HUB_IMAGE_COMPRESS_MIN_BYTES?: string
            /** Model-facing image derivatives (design 2026-1213-0215); the GEMINI_HUB_* names above are fallbacks */
            MODEL_IMAGE_DERIVATIVES?: string
            MODEL_IMAGE_MAX_SIDE?: string
            MODEL_IMAGE_QUALITY?: string
            MODEL_IMAGE_MIN_BYTES?: string
            MODEL_IMAGE_CACHE_MB?: string
            MODEL_IMAGE_TIMEOUT_MS?: string
            /** OpenCode Go relay credentials and model mapping */
            OPENCODE_GO_API_KEY?: string
            OPENCODE_GO_API_URL?: string
            OPENCODE_GO_MODEL_MAP?: string
            DEFAULT_MODEL?: string
            DEEPSEEK_API_URL?: string
            DEEPSEEK_API_KEY?: string
            GROK_API_KEY?: string
            GROK_API_URL?: string
            MCP_SERVERS?: string
            /** Idle lifetime (hours) for /jb jailbreak sessions; default 168 */
            JAILBREAK_TTL_HOURS?: string
            /** Comma-separated chat ids offered send_sms_to_owner and generate_image */
            TOOL_CHAT_IDS?: string
            /** Comma-separated tool names or MCP server keys to switch off */
            DISABLED_TOOLS?: string
            /** '0' turns off history tool */
            HISTORY_TOOLS?: string
            /** Comma-separated chat ids whose history luoxu archives */
            HISTORY_CHAT_IDS?: string
            /** '0' turns off harness_issue tool */
            HARNESS_ISSUES?: string
            /** '0' turns off send_file tool */
            FILE_TOOLS?: string
            /** '0' turns off find_image / fetch_image / send_image tools */
            IMAGE_TOOLS?: string
            /** SearXNG JSON API base URL for find_image(web) */
            IMAGE_SEARCH_URL?: string
            /** Comma-separated SearXNG engine names */
            IMAGE_SEARCH_ENGINES?: string
            /** SearXNG safesearch level: 0 | 1 | 2 */
            IMAGE_SEARCH_SAFESEARCH?: string
            /** '0' disables imageSearch grounding for image generation */
            IMAGE_SEARCH_GROUNDING?: string
            /** '0' turns off find_image(reverse) */
            IMAGE_REVERSE_SEARCH?: string
            /** '0' turns off SauceNAO supplement in reverse image search */
            IMAGE_REVERSE_SEARCH_SAUCENAO?: string
            /** SauceNAO JSON API key */
            SAUCENAO_API_KEY?: string
            /** SauceNAO pacing overrides (ms / daily cap) */
            SAUCENAO_MIN_INTERVAL_MS?: string
            SAUCENAO_DAILY_LIMIT?: string
            SAUCENAO_CIRCUIT_MS?: string
            /** '0' turns off sticker tools */
            STICKER_TOOLS?: string
            /** Sticker set name for sticker tools */
            STICKER_SET_NAME?: string
            /** '0' disables inline grounding citation markers */
            GROUNDING_CITATIONS?: string
            /** '1' additionally allows the model to write full widget HTML */
            WIDGET_ALLOW_HTML?: string
            /** Bot API root for widget calls (default https://api.telegram.org) */
            WIDGET_API_ROOT?: string
            /** '0' skips the startup widget readiness probe */
            WIDGET_READY_CHECK?: string
            /** Chat the owner /widget_probe sends a throwaway widget to */
            WIDGET_PROBE_CHAT_ID?: string
            /** Server limits; defaults 32768 / 4096 */
            WIDGET_MAX_HTML_BYTES?: string
            WIDGET_MAX_GZIP_BYTES?: string
            /** '0' disables the browser login (/web) and its routes */
            WEB_LOGIN?: string
            /** '0' leaves Gemini with its built-in search tools only */
            GEMINI_CLIENT_TOOLS?: string
            /** Telegram user id of the owner send_sms_to_owner reaches */
            OWNER_USER_ID?: string
            /** Owner's name in model-facing text (default 机主) */
            OWNER_DISPLAY_NAME?: string
            /** What the chat calls the owner */
            OWNER_SHORT_NAME?: string
            /** Owner SMS MCP endpoint; empty = no send_sms_to_owner */
            OWNER_SMS_MCP_URL?: string
            /** Bearer token for OWNER_SMS_MCP_URL */
            OWNER_SMS_MCP_TOKEN?: string
            /** '1' lets a TEST_INSTANCE send SMS too */
            OWNER_SMS_ALLOW_TEST?: string
            /** comfy-forward base URL for /pic; replaces PICZIT_ENDPOINT */
            COMFY_FORWARD_URL?: string
            /** How long to keep polling one picture job (default 15min) */
            COMFY_JOB_TIMEOUT_MS?: string
            /** How long to keep polling one video job (default 30min) */
            COMFY_VIDEO_JOB_TIMEOUT_MS?: string
            /** Job poll interval for the first 30s, in ms (default 2000; the offline tests shorten it) */
            COMFY_FAST_POLL_MS?: string
            /** Overrides for the comfy-forward HTTP budgets, in ms */
            COMFY_HEALTH_TIMEOUT_MS?: string
            COMFY_SUBMIT_TIMEOUT_MS?: string
            COMFY_POLL_TIMEOUT_MS?: string
            COMFY_DOWNLOAD_TIMEOUT_MS?: string
            COMFY_VIDEO_DOWNLOAD_TIMEOUT_MS?: string
            /** Grok model that writes /vid storyboards (default grok-4.7) */
            GROK_PROMPT_MODEL?: string
            /** Overrides prompts/h3-video-prompt.md */
            H3_PROMPT_FILE?: string
            /** @deprecated legacy name for COMFY_FORWARD_URL */
            PICZIT_ENDPOINT?: string
            BOT_PROXY?: string
            TGS_CONVERTER_URL?: string
            TG_LOCAL_API_ROOT?: string
            MAX_MEDIA_BYTES?: string
            GCS_BUCKET?: string
            GOOGLE_APPLICATION_CREDENTIALS?: string
            LUOXU_PREVIEW_URL?: string
            /** Optional dedicated OCR endpoint overriding LUOXU_PREVIEW_URL */
            LUOXU_OCR_URL?: string
            /** '0' bypasses the luoxu read caches (JSON TTL/LRU and archived image bytes) */
            LUOXU_CACHE?: string
            /** Luoxu link-preview Instant View polling/cooldown tuning (ms) */
            LUOXU_PREVIEW_POLL_INTERVAL_MS?: string
            LUOXU_PREVIEW_IV_SETTLE_MS?: string
            LUOXU_PREVIEW_IV_RECHECK_COOLDOWN_MS?: string
            /** Custom emoji visual context switches and pool limits */
            CUSTOM_EMOJI_ENABLED?: string
            CUSTOM_EMOJI_PER_MESSAGE?: string
            CUSTOM_EMOJI_CONTEXT_LIMIT?: string
            CUSTOM_EMOJI_CONTEXT_BYTES?: string
            CUSTOM_EMOJI_CONTEXT_TIMEOUT_MS?: string
            CUSTOM_EMOJI_PREVIEW_CONCURRENCY?: string
            CUSTOM_EMOJI_ACQUISITION_CONCURRENCY?: string
            CUSTOM_EMOJI_ACQUISITION_QUEUE?: string
            CUSTOM_EMOJI_ACQUISITION_TIMEOUT_MS?: string
            CUSTOM_EMOJI_ASSET_TIMEOUT_MS?: string
            CUSTOM_EMOJI_RECOVERY_BATCH?: string
            CUSTOM_EMOJI_RECOVERY_INTERVAL_MS?: string
            CUSTOM_EMOJI_TELEGRAM_CONCURRENCY?: string
            CUSTOM_EMOJI_TELEGRAM_QUEUE?: string
            /** Sliding batch window for merging a burst of triggers (default 500ms) */
            MENTION_BATCH_WINDOW_MS?: string
            /** Bounded wait (ms) for interjected media/preview/OCR (default 6000) */
            INTERJECTION_MEDIA_WAIT_MS?: string
            /** Max trigger interjections accepted per active reply session (default 10) */
            INTERJECTION_MAX_PER_SESSION?: string
            /** Max passive reply-tree messages absorbed per tool round (default 10) */
            INTERJECTION_MAX_PASSIVE_PER_ROUND?: string
            /** Control panel HTTP port; unset = no panel server (set in compose, never in .env) */
            WEBAPP_PORT?: string
            /** Public URL of the panel, for the private-chat web_app button */
            WEBAPP_PUBLIC_URL?: string
            /** BotFather short name of the Mini App, for group Direct Links (default panel) */
            WEBAPP_BOT_SHORT_NAME?: string
            /** '0' disables panel SSE streams (circuit breaker; default on) */
            PANEL_SSE_ENABLED?: string
            /** Base URL of the widget-render sidecar; empty = rendering off (default http://widget-render:8099) */
            WIDGET_RENDER_URL?: string
            /** '1' lets groups use send_widget through the Mini App link fallback */
            WIDGET_GROUP_FALLBACK?: string
            /** '0' turns off the public share pages and the share API */
            SHARE_ENABLED?: string
            /** '0' stops expanding own /s/<token> links inside model context */
            SHARE_CONTEXT_EXPAND?: string
            WORKSPACE_MAX_FILE_BYTES?: string
            WORKSPACE_MAX_CONVERSATION_BYTES?: string
            WORKSPACE_MAX_FILES?: string
            WORKSPACE_MAX_GLOBAL_BYTES?: string
            /** '0' falls back to the legacy full static format section without L1 legends */
            PROMPT_FORMAT_LEGEND?: string
            /** Override repository skills directory (tests) */
            SKILLS_DIR?: string
            NOTEPAD_MAX_ENTRIES?: string
            NOTEPAD_MAX_CHAT_CHARS?: string
            NOTEPAD_MAX_GLOBAL_BYTES?: string
            SCHEDULER_MAX_PER_CHAT?: string
            SCHEDULER_MAX_PER_USER?: string
            SCHEDULER_MAX_GLOBAL?: string
            /** '0' turns off the /share and /shareone commands */
            SHARE_COMMAND?: string
            /** '0' turns off the long-thinking link pages and the link mode */
            THINKING_LINK?: string
            /** '0' turns off the public Google-search page and the folded search footer */
            SEARCH_LINK?: string
            /** '0' turns off the public tool-call log page and the folded Tools block */
            TOOL_LOG_LINK?: string
            /** HMAC secret for signed widget URLs (default: derived from BOT_TOKEN) */
            WEBAPP_SHARE_SECRET?: string
            /** Multiplier for the Telegram call pacing; tests only, unset in production */
            EDIT_COORDINATOR_TIME_SCALE?: string
            /** Database file; the default is used only inside the production container */
            DB_PATH?: string
            /** Directory for externalized media_cache binary blobs; defaults to `<dbDir>/<dbName>.blobs` */
            MEDIA_BLOB_DIR?: string
            /** 'true'/'1' writes media externally to MediaBlobStore (default true); 'false'/'0' keeps legacy inline writes */
            MEDIA_EXTERNAL_WRITE?: string
            /** '0'/'false' disables throttled background migration of legacy inline SQLite media rows */
            MEDIA_EXTERNALIZE_MIGRATE?: string
            /** Disk byte budget for externalized media_cache blobs before LRU eviction (default 2 GiB) */
            MEDIA_BLOB_MAX_BYTES?: string
            /** How long the pool keeps an idle connection, in ms; tests only, unset in production */
            DB_POOL_IDLE_MS?: string
            /** Comma-separated allowlisted chat/user ids (Fail-Closed; empty = owner DM only) */
            ALLOWED_CHAT_IDS?: string
            /** Comma-separated sender user ids silently ignored by the sender gate */
            IGNORED_SENDER_IDS?: string
            /** '1' marks the dev/test instance */
            TEST_INSTANCE?: string
        }
    }
}

export {}
