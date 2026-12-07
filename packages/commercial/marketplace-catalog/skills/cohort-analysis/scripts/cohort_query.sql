-- 同期群留存分析基础 SQL 取数模板
-- 用途：产出 (user_id, cohort_date, activity_date) 明细表，供 scripts/cohort_retention.py 直接分析。
-- 使用前请按实际数仓表名、时间字段与核心活跃事件类型替换占位字段。

-- ============================================================
-- 第 1 步：定义用户入群周期（每个用户一行）
-- ============================================================
WITH cohort_membership AS (
    SELECT
        user_id,
        DATE_TRUNC('month', signup_date) AS cohort_date  -- 可改为 'week' 或 'day'
    FROM users
    WHERE
        signup_date >= '2025-01-01'      -- 分析起始日期
        AND is_test_account = FALSE      -- 剔除内部与测试账号
),

-- ============================================================
-- 第 2 步：定义核心活跃/留存事件
-- ============================================================
activity_events AS (
    SELECT
        user_id,
        DATE_TRUNC('month', event_date) AS activity_date  -- 粒度须与 cohort_date 一致
    FROM user_events
    WHERE
        event_type = 'core_action'       -- 替换为你的核心留存事件
        AND event_date >= '2025-01-01'
),

-- ============================================================
-- 第 3 步：关联入群与后续活跃（过滤早于入群日的脏数据并去重）
-- ============================================================
cohort_activity AS (
    SELECT DISTINCT
        c.user_id,
        c.cohort_date,
        a.activity_date
    FROM cohort_membership c
    INNER JOIN activity_events a
        ON c.user_id = a.user_id
        AND a.activity_date >= c.cohort_date
)

SELECT
    user_id,
    cohort_date,
    activity_date
FROM cohort_activity
ORDER BY cohort_date, user_id, activity_date;

-- ============================================================
-- 变体：收入留存（NRR / Revenue Retention）
-- 将第 2 步替换为按周期聚合实付金额，并在最终导出列增加 revenue 字段：
-- ============================================================
/*
activity_events AS (
    SELECT
        user_id,
        DATE_TRUNC('month', payment_date) AS activity_date,
        SUM(amount)                       AS revenue
    FROM payments
    WHERE status = 'succeeded'
    GROUP BY 1, 2
)
*/
