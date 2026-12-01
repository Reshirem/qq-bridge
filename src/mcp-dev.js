// 编程交接 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 定位：主会话只负责「看清楚 + 写 plan」，改代码、重启服务、跑校验和监控由独立的
// dev 子服务（src/dev-worker.js，直调本机 opencode CLI）完成。本 server 只做队列读写，
// 不执行任何代码、不访问网络、不依赖桥接或 DSH 存活：
//   - 主会话把 plan 落成 state/dev-tasks/<id>.json 即完成交接；
//   - 子服务消费后把过程与判定写进 state/dev-results/<id>.json；
//   - 主会话再通过 task_result 读到「具体做了什么、怎么想的、现在服务是否正常」。
//
// 这样即使桥接或 DSH 在改动过程中重启，已入队的任务也不会丢；主会话也不会因为
// 自己改自己而起不来。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  appendAudit,
  cancelTask,
  createTask,
  listTasks,
  queueSummary,
  readResult,
  readTask,
  readWorkerLock,
  renderTaskPrompt,
} from './dev-tasks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function isDevAgentEnabled(root = DEFAULT_ROOT) {
  try {
    let raw = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const cfg = JSON.parse(raw);
    return cfg?.devAgent?.enabled !== false;
  } catch {
    return true;
  }
}

/** 构造所有 MCP 工具处理函数；拆出以便离线测试隔离临时目录，不碰真实仓库 state/。 */
export function createDevToolHandlers(root = DEFAULT_ROOT) {
  /** 结果摘要：只给模型看判断所需的字段，日志按需在 task_result 里展开。 */
  const summarize = (task) => {
    const result = readResult(root, task.id);
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      createdAt: task.createdAt,
      startedAt: task.startedAt ?? null,
      finishedAt: task.finishedAt ?? null,
      attempts: task.attempts ?? 0,
      ...(result ? {
        outcome: result.status,
        verdict: result.verdict?.summary ?? null,
        passed: result.verdict?.passed ?? null,
        changedFiles: result.changes?.files ?? [],
        restarted: result.restart?.performed ?? false,
        healthOk: result.health?.ok ?? null,
      } : {}),
    };
  };

  return {
    async submit_plan({ title, planMarkdown, prompt, contextFiles, acceptance, priority, restart, model, variant }) {
      try {
        if (!isDevAgentEnabled(root)) {
          return failure('编程交接已禁用（config.json devAgent.enabled=false），无法提交任务。');
        }
        const { task, created, duplicateOf } = createTask(root, {
          title, planMarkdown, prompt, contextFiles, acceptance, priority, restart, model, variant,
          createdBy: 'desktop-agent',
        }, {});
        appendAudit(root, { actor: 'desktop-agent', action: created ? 'enqueue' : 'dedupe', id: task.id, title: task.title });
        return text({
          id: task.id,
          created,
          duplicateOf: duplicateOf ?? null,
          status: task.status,
          priority: task.priority,
          model: task.model ?? null,
          variant: task.variant ?? null,
          note: created
            ? '已入队。dev 子服务会按优先级消费；之后用 task_result 查看它做了什么、怎么判定的。'
            : '已存在同计划的在途任务，未重复入队；用 task_result 查看进度。',
        });
      } catch (error) {
        return failure(`提交失败：${error?.message ?? error}`);
      }
    },

    async list_tasks({ status, limit } = {}) {
      try {
        const tasks = listTasks(root, { status, limit: limit ?? 20 });
        if (!tasks.length) return text('当前没有匹配的编程任务。');
        return text({ count: tasks.length, tasks: tasks.map(summarize) });
      } catch (error) {
        return failure(`读取任务列表失败：${error?.message ?? error}`);
      }
    },

    async task_result({ id, includeLogs, logChars }) {
      try {
        const task = readTask(root, id);
        if (!task) return failure(`找不到任务 ${id}`);
        const result = readResult(root, id);
        if (!result) {
          return text({
            task: { id: task.id, title: task.title, status: task.status, createdAt: task.createdAt },
            note: task.status === 'pending'
              ? '任务还在排队，dev 子服务尚未开始。'
              : '任务已开始但还没有写回结果，稍后再看。',
          });
        }
        const budget = logChars ?? 4000;
        const payload = {
          task: { id: task.id, title: task.title, status: task.status, planMarkdown: task.planMarkdown },
          result: {
            ...result,
            logs: includeLogs === false ? undefined : String(result.logs ?? '').slice(-budget),
            thought: includeLogs === false ? undefined : String(result.thought ?? '').slice(-budget),
          },
        };
        return text(payload);
      } catch (error) {
        return failure(`读取任务结果失败：${error?.message ?? error}`);
      }
    },

    async cancel_task({ id, reason }) {
      try {
        const outcome = cancelTask(root, id);
        if (!outcome.ok) return failure(outcome.error);
        appendAudit(root, { actor: 'desktop-agent', action: 'cancel', id, reason: reason ?? '' });
        return text({ id, status: outcome.task.status, note: '已取消。' });
      } catch (error) {
        return failure(`取消失败：${error?.message ?? error}`);
      }
    },

    async preview_prompt({ id }) {
      try {
        const task = readTask(root, id);
        if (!task) return failure(`找不到任务 ${id}`);
        return text(renderTaskPrompt(task, { root }));
      } catch (error) {
        return failure(`生成预览失败：${error?.message ?? error}`);
      }
    },

    async queue_status() {
      try {
        const summary = queueSummary(root);
        const worker = readWorkerLock(root);
        return text({
          enabled: isDevAgentEnabled(root),
          counts: summary.counts,
          total: summary.total,
          latest: summary.latest ? summarize(summary.latest) : null,
          worker,
        });
      } catch (error) {
        return failure(`读取队列状态失败：${error?.message ?? error}`);
      }
    },
  };
}

function createServer(root = DEFAULT_ROOT) {
  const server = new McpServer({ name: 'dev', version: '0.2.1-r1' });
  const handlers = createDevToolHandlers(root);

  server.tool(
    'submit_plan',
    '把一份编程需求交给独立的 dev 子服务执行（它直接调用本机 opencode，负责改代码、重启桥接/DSH 并做健康判定）。你不是执行方：先读代码把 plan 写清楚，再提交。planMarkdown 必须包含目标、涉及文件、具体改动步骤与验收标准；写得越具体，交接越不容易跑偏。任务落盘后即使桥接或 DSH 重启也不会丢。',
    {
      title: z.string().min(1).max(120).describe('一句话任务标题，例如「给 preset 增加只读工具放行」'),
      planMarkdown: z.string().min(1).describe('完整 plan（Markdown）：目标 / 涉及文件 / 步骤 / 验收标准 / 风险与回滚。子服务会原样按它执行'),
      prompt: z.string().optional().describe('补充说明：背景、复现方式、特别约束（可选）'),
      contextFiles: z.array(z.string()).optional().describe('希望对方优先阅读的文件（相对仓库根的路径，例如 src/bridge.js）'),
      acceptance: z.array(z.string()).optional().describe('验收标准条目，例如「npm test 全绿」「/api/status 返回 ok」'),
      model: z.string().optional().describe('本条任务用哪个 opencode 模型（provider/model，例如 opencode/deepseek-v4.1-flash-free）；留空用桥接配置的默认模型。难改动可以指定更强的模型'),
      variant: z.string().optional().describe('本条任务的思考档（opencode 的 model#variant，例如 low / high / max，具体可用档随模型不同）；留空用配置里的默认档'),
      priority: z.number().min(0).max(100).optional().describe('优先级 0-100，越大越先执行，默认 50'),
      restart: z.boolean().optional().describe('改完是否重启桥接做健康检查；默认由子服务按改动文件自动判断'),
    },
    handlers.submit_plan,
  );

  server.tool(
    'list_tasks',
    '列出编程交接任务及其状态（默认最新 20 条）。用来看自己提过哪些需求、谁还在跑、哪些已经完成或失败。',
    {
      status: z.enum(['pending', 'running', 'done', 'failed', 'cancelled']).optional().describe('只看某个状态'),
      limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 20'),
    },
    handlers.list_tasks,
  );

  server.tool(
    'task_result',
    '查看某个编程任务的执行结果：改动文件与 diff 统计、离线校验、重启与健康基线（桥接是否起来、DSH 是否正常）、以及 opencode 侧大模型给出的最终判定与理由。用它确认「对方具体做了什么、思路是什么、现在服务是否正常」。',
    {
      id: z.string().describe('任务 id，例如 dev-20261201-101530-ab12'),
      includeLogs: z.boolean().optional().describe('是否带上执行日志尾部（默认 true）'),
      logChars: z.number().int().min(200).max(20000).optional().describe('日志最多返回多少字符，默认 4000'),
    },
    handlers.task_result,
  );

  server.tool(
    'cancel_task',
    '取消一条还在排队（pending）的编程任务。已开始执行的任务不能取消，需要等它跑完再看结果。',
    {
      id: z.string().describe('要取消的任务 id'),
      reason: z.string().max(300).optional().describe('取消原因（写入审计）'),
    },
    handlers.cancel_task,
  );

  server.tool(
    'preview_prompt',
    '查看某条已提交任务最终会交给 opencode 的完整指令文本（含 plan 原样透传），便于复核交接指令是否清楚。',
    {
      id: z.string().describe('任务 id'),
    },
    handlers.preview_prompt,
  );

  server.tool(
    'queue_status',
    '查看编程队列整体状态：是否启用、各状态计数、子服务进程是否存活、最近一条任务。用来快速判断子服务是活着还是在摆烂。',
    {},
    handlers.queue_status,
  );

  return server;
}

const IS_DIRECT_RUN = (() => {
  try {
    const entry = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : '';
    return entry.toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();

if (IS_DIRECT_RUN) {
  const server = createServer(DEFAULT_ROOT);
  await server.connect(new StdioServerTransport());
}
