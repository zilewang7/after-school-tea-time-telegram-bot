/**
 * Read-only feature adoption review against the production database.
 *
 * Reuses `scripts/lib/production.mts` (`docker exec k-on-bot`, read-only SQLite
 * with `PRAGMA query_only = ON`) and prints a compact Markdown report (or JSON
 * with `--json`) covering:
 *   1. Command / platform / model / route distribution (`reply_metrics`)
 *   2. Tool call totals and failure rates (`reply_metrics.toolUsage`)
 *   3. New-feature adoption across permanent tables (thinking/priority/resume/
 *      generate_image/shares/folded pages/web login/harness issues)
 *   4. Chat setting enablement and settings_audit change frequency
 *   5. 7-day rolling-window supplement (`/pic`, `/vid`, `/jb`, workspace, rich)
 *
 * Usage:
 *   npx tsx scripts/ops/feature-review.mts
 *   npx tsx scripts/ops/feature-review.mts --days 90
 *   npx tsx scripts/ops/feature-review.mts --days 30 --json
 */
import { queryProduction } from '../lib/production.mts';

const DEFAULT_DAYS = 30;
const SHORT_WINDOW_DAYS = 7;

interface ReviewOptions {
    readonly days: number;
    readonly json: boolean;
}

const usage = (): never => {
    console.error('usage: npx tsx scripts/ops/feature-review.mts [--days N] [--json]');
    process.exit(2);
};

const parseOptions = (argv: readonly string[]): ReviewOptions => {
    let days = DEFAULT_DAYS;
    let json = false;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index] ?? '';
        if (arg === '--days') {
            const raw = argv[(index += 1)];
            const parsed = Number(raw);
            if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 3650) usage();
            days = parsed;
        } else if (arg === '--json') {
            json = true;
        } else {
            usage();
        }
    }
    return { days, json };
};

const buildQueries = (days: number) => {
    const windowExpr = `datetime('now', '-${days} days')`;
    const shortExpr = `datetime('now', '-${SHORT_WINDOW_DAYS} days')`;
    return {
        commandModels: `
            SELECT
              commandType,
              platform,
              model,
              COALESCE(route, 'default') AS route,
              COUNT(*) AS attempts,
              SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END) AS ok_cnt,
              SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS err_cnt,
              COUNT(DISTINCT chatId) AS active_chats,
              COUNT(DISTINCT triggerUserId) AS unique_users
            FROM reply_metrics
            WHERE startedAt >= ${windowExpr}
            GROUP BY commandType, platform, model, COALESCE(route, 'default')
            ORDER BY attempts DESC
        `,
        tools: `
            SELECT
              json_extract(j.value, '$.name') AS tool_name,
              SUM(json_extract(j.value, '$.count')) AS total_calls,
              SUM(json_extract(j.value, '$.failed')) AS failed_calls,
              COUNT(DISTINCT rm.id) AS replies_used,
              COUNT(DISTINCT rm.chatId) AS active_chats
            FROM reply_metrics rm, json_each(rm.toolUsage) j
            WHERE rm.startedAt >= ${windowExpr}
              AND rm.toolUsage IS NOT NULL
            GROUP BY tool_name
            ORDER BY total_calls DESC
        `,
        features: `
            SELECT 'replies_total' AS feature, COUNT(*) AS cnt, COUNT(DISTINCT chatId) AS chats
              FROM reply_metrics WHERE startedAt >= ${windowExpr}
            UNION ALL
            SELECT 'comfy_pic_metrics', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND commandType = 'pic'
            UNION ALL
            SELECT 'comfy_vid_metrics', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND commandType = 'vid'
            UNION ALL
            SELECT 'thinking_effort_custom', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND thinkingEffortRequested IS NOT NULL
            UNION ALL
            SELECT 'priority_paygo_requested', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND tierRequested = 'priority'
            UNION ALL
            SELECT 'checkpoint_resumed', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND resumedRounds IS NOT NULL
            UNION ALL
            SELECT 'in_reply_generate_image', COUNT(*), COUNT(DISTINCT chatId)
              FROM reply_metrics WHERE startedAt >= ${windowExpr} AND imageGenerationUsage IS NOT NULL
            UNION ALL
            SELECT 'share_links_user', COUNT(*), COUNT(DISTINCT chatId)
              FROM share_links WHERE createdAt >= ${windowExpr} AND source = 'user'
            UNION ALL
            SELECT 'share_links_widget_fallback', COUNT(*), COUNT(DISTINCT chatId)
              FROM share_links WHERE createdAt >= ${windowExpr} AND source = 'widget'
            UNION ALL
            SELECT 'thinking_links_folded', COUNT(*), COUNT(DISTINCT chatId)
              FROM thinking_links WHERE createdAt >= ${windowExpr}
            UNION ALL
            SELECT 'search_links_folded', COUNT(*), COUNT(DISTINCT chatId)
              FROM search_links WHERE createdAt >= ${windowExpr}
            UNION ALL
            SELECT 'tool_log_pages_folded', COUNT(*), COUNT(DISTINCT chatId)
              FROM tool_log_pages WHERE createdAt >= ${windowExpr}
            UNION ALL
            SELECT 'web_login_sessions', COUNT(*), COUNT(DISTINCT userId)
              FROM panel_web_sessions WHERE createdAt >= ${windowExpr}
            UNION ALL
            SELECT 'harness_issues_created', COUNT(*), COUNT(DISTINCT chatId)
              FROM harness_issues WHERE createdAt >= ${windowExpr}
        `,
        chatSettings: `
            SELECT
              COUNT(*) AS chats_with_settings,
              SUM(CASE WHEN richReplies = 1 THEN 1 ELSE 0 END) AS rich_replies_on,
              SUM(CASE WHEN promptTemplatesAuto = 1 OR promptTemplateIds IS NOT NULL THEN 1 ELSE 0 END) AS templates_used,
              SUM(CASE WHEN toolOverrides IS NOT NULL THEN 1 ELSE 0 END) AS tool_overrides_set,
              SUM(CASE WHEN thinkingEffort IS NOT NULL THEN 1 ELSE 0 END) AS thinking_effort_set,
              SUM(CASE WHEN geminiPriority = 1 THEN 1 ELSE 0 END) AS priority_on
            FROM chat_settings
        `,
        settingsAudit: `
            SELECT key, COUNT(*) AS changes, COUNT(DISTINCT actorId) AS actors
            FROM settings_audit
            WHERE createdAt >= ${windowExpr}
            GROUP BY key
            ORDER BY changes DESC
        `,
        shortWindowCommands: `
            SELECT
              CASE
                WHEN fromBotSelf = 1 AND text LIKE '[生成的图片]%' THEN 'comfy_pic_delivered'
                WHEN fromBotSelf = 1 AND text LIKE '[生成的视频]%' THEN 'comfy_vid_delivered'
                WHEN (fromBotSelf = 0 OR fromBotSelf IS NULL) AND (text LIKE '/pic %' OR text = '/pic' OR text LIKE '/picunsafe%') THEN 'cmd_pic_triggered'
                WHEN (fromBotSelf = 0 OR fromBotSelf IS NULL) AND (text LIKE '/vid %' OR text = '/vid' OR text LIKE '/vidunsafe%') THEN 'cmd_vid_triggered'
              END AS kind,
              COUNT(*) AS cnt,
              COUNT(DISTINCT chatId) AS chats
            FROM telegram_messages
            WHERE date >= ${shortExpr}
              AND (
                (fromBotSelf = 1 AND (text LIKE '[生成的图片]%' OR text LIKE '[生成的视频]%'))
                OR ((fromBotSelf = 0 OR fromBotSelf IS NULL) AND (text LIKE '/pic%' OR text LIKE '/vid%'))
              )
            GROUP BY kind
        `,
        shortWindowActivity: `
            SELECT 'jailbreak_sessions_7d' AS item, COUNT(*) AS cnt, COUNT(DISTINCT chatId) AS chats
              FROM jailbreak_sessions WHERE createdAt >= ${shortExpr}
            UNION ALL
            SELECT 'workspace_files_active_7d', COUNT(*), COUNT(DISTINCT chatId)
              FROM workspace_files WHERE lastUsedAt >= ${shortExpr}
            UNION ALL
            SELECT 'bot_responses_has_widget_7d', COUNT(*), COUNT(DISTINCT chatId)
              FROM bot_responses WHERE createdAt >= ${shortExpr} AND json_extract(metadata, '$.hasWidget') = 1
            UNION ALL
            SELECT 'bot_responses_rich_delivery_7d', COUNT(*), COUNT(DISTINCT chatId)
              FROM bot_responses WHERE createdAt >= ${shortExpr} AND versions LIKE '%"delivery":"rich"%'
        `,
    };
};

const formatCell = (value: unknown): string => {
    if (value === null || value === undefined) return '—';
    return String(value).replace(/\|/g, '\\|');
};

const printTable = (title: string, rows: readonly Record<string, unknown>[]): void => {
    console.log(`\n### ${title}\n`);
    if (rows.length === 0) {
        console.log('_(no rows)_');
        return;
    }
    const columns = Object.keys(rows[0] ?? {});
    console.log(`| ${columns.join(' | ')} |`);
    console.log(`| ${columns.map(() => '---').join(' | ')} |`);
    for (const row of rows) {
        console.log(`| ${columns.map((column) => formatCell(row[column])).join(' | ')} |`);
    }
};

const main = (): void => {
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EPIPE') process.exit(0);
        throw error;
    });
    const options = parseOptions(process.argv.slice(2));
    const queries = buildQueries(options.days);

    const report = {
        generatedAt: new Date().toISOString(),
        windowDays: options.days,
        shortWindowDays: SHORT_WINDOW_DAYS,
        commandModels: queryProduction(queries.commandModels, 200),
        tools: queryProduction(queries.tools, 200),
        features: queryProduction(queries.features, 100),
        chatSettings: queryProduction(queries.chatSettings, 10),
        settingsAudit: queryProduction(queries.settingsAudit, 100),
        shortWindowCommands: queryProduction(queries.shortWindowCommands, 50),
        shortWindowActivity: queryProduction(queries.shortWindowActivity, 50),
    };

    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }

    console.log(`# k-on-bot Feature Usage Review (last ${options.days} days)`);
    console.log(`Generated at: ${report.generatedAt}`);
    printTable(`1. Command / Platform / Model / Route (${options.days}d)`, report.commandModels);
    printTable(`2. Tool Calls & Failure Rates (${options.days}d)`, report.tools);
    printTable(`3. Feature Adoption Summary (${options.days}d)`, report.features);
    printTable('4a. Chat Settings Adoption (current)', report.chatSettings);
    printTable(`4b. Settings Audit Changes (${options.days}d)`, report.settingsAudit);
    printTable(`5a. /pic & /vid Rolling Window (${SHORT_WINDOW_DAYS}d)`, report.shortWindowCommands);
    printTable(`5b. 7-Day Activity Supplement (${SHORT_WINDOW_DAYS}d)`, report.shortWindowActivity);
};

main();
