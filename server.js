require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const app = express();

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const NODE_ENV = process.env.NODE_ENV || "development";

if (!DATABASE_URL) {
    console.error("Missing DATABASE_URL environment variable.");
    process.exit(1);
}

const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: NODE_ENV === "production" ? { rejectUnauthorized: false } : false
});

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

app.use(helmet());

app.use(
    cors({
        origin: function (origin, callback) {
            if (!origin) {
                return callback(null, true);
            }

            if (allowedOrigins.length === 0) {
                return callback(null, true);
            }

            if (allowedOrigins.includes(origin)) {
                return callback(null, true);
            }

            return callback(new Error("CORS origin not allowed."));
        }
    })
);

app.use(express.json({ limit: "16kb" }));

const submitLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        ok: false,
        error: "Too many requests. Please try again later."
    }
});

function isValidPointId(pointId) {
    return typeof pointId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(pointId);
}

function cleanMessageContent(content) {
    if (typeof content !== "string") {
        return "";
    }

    return content.trim();
}

async function query(sql, params = []) {
    return pool.query(sql, params);
}

async function ensureDatabaseSchema() {
    await query(`
    CREATE TABLE IF NOT EXISTS ar_points (
      id SERIAL PRIMARY KEY,
      point_id TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      view_count INTEGER NOT NULL DEFAULT 0,
      score NUMERIC(3, 1) NOT NULL DEFAULT 4.8,
      chart_labels JSONB NOT NULL DEFAULT '["周一","周二","周三","周四","周五"]',
      chart_values JSONB NOT NULL DEFAULT '[12,25,18,30,22]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ar_points_point_id_format CHECK (point_id ~ '^[a-zA-Z0-9_-]{1,64}$')
    );
  `);

    await query(`
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      point_id TEXT NOT NULL REFERENCES ar_points(point_id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT messages_content_length CHECK (char_length(content) BETWEEN 1 AND 300)
    );
  `);

    await query(`
    CREATE INDEX IF NOT EXISTS idx_messages_point_id_created_at
    ON messages (point_id, created_at DESC);
  `);

    await seedDefaultPoints();
}

async function seedDefaultPoints() {
    await query(
        `
    INSERT INTO ar_points (
      point_id,
      title,
      description,
      view_count,
      score,
      chart_labels,
      chart_values
    )
    VALUES (
      $1,
      $2,
      $3,
      0,
      4.8,
      $4::jsonb,
      $5::jsonb
    )
    ON CONFLICT (point_id) DO NOTHING;
    `,
        [
            "point_01",
            "测试点位",
            "这是从 PostgreSQL 数据库返回的点位介绍。",
            JSON.stringify(["周一", "周二", "周三", "周四", "周五"]),
            JSON.stringify([12, 25, 18, 30, 22])
        ]
    );
}

async function getPoint(pointId) {
    const result = await query(
        `
    SELECT *
    FROM ar_points
    WHERE point_id = $1;
    `,
        [pointId]
    );

    if (result.rows.length === 0) {
        return null;
    }

    return result.rows[0];
}

async function incrementViewCount(pointId) {
    const result = await query(
        `
    UPDATE ar_points
    SET view_count = view_count + 1,
        updated_at = NOW()
    WHERE point_id = $1
    RETURNING *;
    `,
        [pointId]
    );

    if (result.rows.length === 0) {
        return null;
    }

    return result.rows[0];
}

async function getLatestMessage(pointId) {
    const result = await query(
        `
    SELECT content
    FROM messages
    WHERE point_id = $1
    ORDER BY created_at DESC
    LIMIT 1;
    `,
        [pointId]
    );

    if (result.rows.length === 0) {
        return "暂无留言";
    }

    return result.rows[0].content;
}

async function getRecentMessages(pointId) {
    const result = await query(
        `
    SELECT content, created_at
    FROM messages
    WHERE point_id = $1
    ORDER BY created_at DESC
    LIMIT 100;
    `,
        [pointId]
    );

    return result.rows.map((row) => ({
        content: row.content,
        createdAt: row.created_at
    }));
}

async function getMessageChartData(pointId) {
    const result = await query(
        `
    WITH days AS (
      SELECT generate_series(
        ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date - 4),
        (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date,
        INTERVAL '1 day'
      )::date AS day
    )
    SELECT
      TO_CHAR(days.day, 'MM-DD') AS label,
      COUNT(messages.id)::int AS value
    FROM days
    LEFT JOIN messages
      ON messages.point_id = $1
      AND (messages.created_at AT TIME ZONE 'Asia/Shanghai')::date = days.day
    GROUP BY days.day
    ORDER BY days.day;
    `,
        [pointId]
    );

    return {
        labels: result.rows.map((row) => row.label),
        values: result.rows.map((row) => Number(row.value))
    };
}

function toStringArray(value) {
    if (Array.isArray(value)) {
        return value.map(String);
    }

    return [];
}

function toNumberArray(value) {
    if (Array.isArray(value)) {
        return value.map(Number);
    }

    return [];
}

function buildDetailResponse(point, latestMessage, messages, chartData) {
    const viewCount = Number(point.view_count || 0);
    const score = Number(point.score || 0);

    return {
        pointId: point.point_id,
        title: point.title,
        description: point.description,
        viewCount: viewCount,
        score: score,
        latestMessage: latestMessage,
        messages: messages,
        arSummary: `访问 ${viewCount} 次｜评分 ${score.toFixed(1)}`,
        chartLabels: chartData.labels,
        chartValues: chartData.values
    };
}

app.get("/health", async (req, res) => {
    try {
        await query("SELECT 1;");

        res.json({
            ok: true,
            message: "Location AR backend is running.",
            database: "connected",
            environment: NODE_ENV
        });
    } catch (error) {
        console.error("GET /health database error:", error);

        res.status(500).json({
            ok: false,
            error: "Database connection failed."
        });
    }
});

app.get("/api/ar/detail", async (req, res) => {
    try {
        const pointId = req.query.pointId;

        if (!isValidPointId(pointId)) {
            return res.status(400).json({
                ok: false,
                error: "Invalid or missing pointId."
            });
        }

        const existingPoint = await getPoint(pointId);

        if (!existingPoint) {
            return res.status(404).json({
                ok: false,
                error: `Point not found: ${pointId}`
            });
        }

        const updatedPoint = await incrementViewCount(pointId);
        const latestMessage = await getLatestMessage(pointId);
        const recentMessages = await getRecentMessages(pointId);
        const chartData = await getMessageChartData(pointId);

        return res.json(buildDetailResponse(updatedPoint, latestMessage, recentMessages, chartData));
    } catch (error) {
        console.error("GET /api/ar/detail error:", error);

        return res.status(500).json({
            ok: false,
            error: "Internal server error."
        });
    }
});

app.post("/api/ar/submit", submitLimiter, async (req, res) => {
    try {
        const pointId = req.body.pointId;
        const content = cleanMessageContent(req.body.content);

        if (!isValidPointId(pointId)) {
            return res.status(400).json({
                ok: false,
                error: "Invalid or missing pointId."
            });
        }

        if (!content) {
            return res.status(400).json({
                ok: false,
                error: "Content is empty."
            });
        }

        if (content.length > 300) {
            return res.status(400).json({
                ok: false,
                error: "Content is too long. Maximum length is 300 characters."
            });
        }

        const point = await getPoint(pointId);

        if (!point) {
            return res.status(404).json({
                ok: false,
                error: `Point not found: ${pointId}`
            });
        }

        await query(
            `
      INSERT INTO messages (point_id, content)
      VALUES ($1, $2);
      `,
            [pointId, content]
        );

        await query(
            `
      UPDATE ar_points
      SET updated_at = NOW()
      WHERE point_id = $1;
      `,
            [pointId]
        );

        return res.json({
            ok: true,
            message: "留言已保存。",
            pointId: pointId,
            latestMessage: content
        });
    } catch (error) {
        console.error("POST /api/ar/submit error:", error);

        return res.status(500).json({
            ok: false,
            error: "Internal server error."
        });
    }
});

app.use((req, res) => {
    res.status(404).json({
        ok: false,
        error: "Route not found."
    });
});

ensureDatabaseSchema()
    .then(() => {
        app.listen(PORT, "0.0.0.0", () => {
            console.log(`Location AR backend running on port ${PORT}`);
            console.log(`Environment: ${NODE_ENV}`);
        });
    })
    .catch((error) => {
        console.error("Failed to initialize database:", error);
        process.exit(1);
    });