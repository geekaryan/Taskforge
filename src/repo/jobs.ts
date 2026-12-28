import { pool } from "../db";


export interface Job {
    id: string;
    queue: string;
    payload: unknown;
    priority: number;
    status: "queued" | "running" | "completed" | "dead";
    attempts: number;
    max_attempts: number;
    run_at: Date;
    idempotency_key: string | null;
}

export interface NewJob {
    payload: unknown;
    queue?: string;
    priority?: number;
    runAt?: Date;
    maxAttempts?: number;
    idempotencyKey?: string;
}

export async function createJob(input: NewJob): Promise<Job> {
    const { rows } = await pool.query<Job>(
        `INSERT INTO jobs (queue, payload, priority, run_at, max_attempts, idempotency_key, status)
        VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5, $6,
        CASE WHEN $4::timestamptz > now() THEN 'delayed' ELSE 'queued' END)
        ON CONFLICT (queue, idempotency_key) WHERE idempotency_key IS NOT NULL
        DO UPDATE SET queue = jobs.queue
        RETURNING *`,
        [
            input.queue ?? "default",
            JSON.stringify(input.payload),
            input.priority ?? 5,
            input.runAt ?? null,
            input.maxAttempts ?? 5,
            input.idempotencyKey ?? null,
        ],
    );
    const job = rows[0];
    if (!job) throw new Error ("createJob returned no row");
    return job;
}

export async function getJob(id: string): Promise<Job | null>{
    const { rows } = await pool.query<Job>("SELECT * FROM jobs WHERE id = $1", [id]);
    return rows[0] ?? null;
}