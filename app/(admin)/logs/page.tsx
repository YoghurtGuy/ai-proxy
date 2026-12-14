"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Eye,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useResource } from "@/lib/client";
import { formatCost, formatMs, formatNumber, formatTime } from "@/lib/format";
import type { LogSortDir, LogSortField } from "@/lib/log-query";
import type { RequestLogLine } from "@/lib/types";
import { cn } from "cn";

type LogRow = RequestLogLine & { cost?: number | null };

interface LogDetail {
  log: RequestLogLine;
  req: string | null;
  resp: string | null;
  truncated: boolean;
}

interface ParsedMessage {
  role: string;
  text: string;
  images: string[];
}

type TimePreset = "all" | "1h" | "6h" | "24h" | "today" | "yesterday" | "7d" | "custom";

const TIME_PRESETS: { id: Exclude<TimePreset, "custom">; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "1h", label: "近 1 小时" },
  { id: "6h", label: "近 6 小时" },
  { id: "24h", label: "近 24 小时" },
  { id: "today", label: "今天" },
  { id: "yesterday", label: "昨天" },
  { id: "7d", label: "近 7 天" },
];

const STATUS_LABELS: Record<string, string> = {
  all: "全部",
  ok: "成功 (2xx)",
  error: "全部失败",
  "429": "429 限流",
  "4xx": "4xx 错误",
  "5xx": "5xx 错误",
};

const STREAM_LABELS: Record<string, string> = {
  all: "全部",
  true: "流式",
  false: "非流式",
};

const RETRIED_LABELS: Record<string, string> = {
  all: "全部",
  yes: "发生重试",
  no: "未重试",
};

const BODY_LABELS: Record<string, string> = {
  all: "全部",
  true: "有正文",
  false: "无正文",
};

const MIN_MS_LABELS: Record<string, string> = {
  "0": "不限",
  "1000": "≥ 1s",
  "3000": "≥ 3s",
  "5000": "≥ 5s",
  "10000": "≥ 10s",
  "30000": "≥ 30s",
};

const LIMIT_OPTIONS = ["50", "100", "200", "500", "1000"] as const;

const DEFAULT_SORT_DIR: Record<LogSortField, LogSortDir> = {
  ts: "desc",
  model: "asc",
  status: "desc",
  pt: "desc",
  ct: "desc",
  cost: "desc",
  ttftMs: "desc",
  ms: "desc",
  retries: "desc",
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toLocalDateStr(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalDatetimeInput(ts: number): string {
  const d = new Date(ts);
  return `${toLocalDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function parseDatetimeInput(val: string, endOfMinute = false): number | undefined {
  if (!val) return undefined;
  const ts = new Date(val).getTime();
  if (!Number.isFinite(ts)) return undefined;
  return endOfMinute ? ts + 59_999 : ts;
}

function computePresetRange(preset: Exclude<TimePreset, "custom">): { from: string; to: string } {
  if (preset === "all") return { from: "", to: "" };
  const now = Date.now();
  if (preset === "1h") return { from: toLocalDatetimeInput(now - 3_600_000), to: "" };
  if (preset === "6h") return { from: toLocalDatetimeInput(now - 6 * 3_600_000), to: "" };
  if (preset === "24h") return { from: toLocalDatetimeInput(now - 24 * 3_600_000), to: "" };
  if (preset === "today") return { from: `${toLocalDateStr(new Date(now))}T00:00`, to: "" };
  if (preset === "yesterday") {
    const y = toLocalDateStr(new Date(now - 86_400_000));
    return { from: `${y}T00:00`, to: `${y}T23:59` };
  }
  const start = toLocalDateStr(new Date(now - 6 * 86_400_000));
  return { from: `${start}T00:00`, to: "" };
}

function isPreviewableImageUrl(url: unknown): url is string {
  return typeof url === "string" && (/^data:image\//i.test(url) || /^https?:\/\//i.test(url));
}

function extractMessageParts(content: unknown): { text: string; images: string[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) {
    return { text: content == null ? "" : JSON.stringify(content, null, 2), images: [] };
  }
  const texts: string[] = [];
  const images: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part) texts.push(part);
      continue;
    }
    if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string" && p.text) {
        texts.push(p.text);
        continue;
      }
      if (p.type === "image_url" || p.type === "image") {
        const imgUrl =
          typeof p.image_url === "string"
            ? p.image_url
            : p.image_url && typeof p.image_url === "object"
              ? (p.image_url as Record<string, unknown>).url
              : undefined;
        if (isPreviewableImageUrl(imgUrl)) {
          images.push(imgUrl);
        } else if (typeof imgUrl === "string" && imgUrl) {
          texts.push(`[图片: ${imgUrl}]`);
        } else if (typeof p.file_id === "string" && p.file_id) {
          texts.push(`[图片 file_id: ${p.file_id}]`);
        } else {
          texts.push("[图片]");
        }
        continue;
      }
      if (p.type === "video") {
        const videoUrl = typeof p.video_url === "string" ? p.video_url : "";
        const label = videoUrl ? (videoUrl.length > 160 ? `${videoUrl.slice(0, 160)}…` : videoUrl) : typeof p.file_id === "string" ? `file_id: ${p.file_id}` : "";
        texts.push(label ? `[视频: ${label}]` : "[视频]");
        continue;
      }
      if (p.type === "audio") {
        const audioUrl = typeof p.audio_url === "string" ? p.audio_url : "";
        const label = audioUrl ? (audioUrl.length > 160 ? `${audioUrl.slice(0, 160)}…` : audioUrl) : typeof p.file_id === "string" ? `file_id: ${p.file_id}` : "";
        texts.push(label ? `[音频: ${label}]` : "[音频]");
        continue;
      }
      texts.push(JSON.stringify(p));
    }
  }
  return { text: texts.join("\n"), images };
}

function extractPartText(content: unknown): string {
  return extractMessageParts(content).text;
}

function parseInputMessages(raw: string | null): ParsedMessage[] | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (Array.isArray(obj.messages)) {
      return obj.messages.map((m) => {
        const msg = (m ?? {}) as Record<string, unknown>;
        const parts = extractMessageParts(msg.content);
        return {
          role: typeof msg.role === "string" ? msg.role : "unknown",
          text: parts.text,
          images: parts.images,
        };
      });
    }
    if (typeof obj.prompt === "string") {
      return [{ role: "prompt", text: obj.prompt, images: [] }];
    }
    if (typeof obj.input === "string") {
      return [{ role: "input", text: obj.input, images: [] }];
    }
    if (obj.state !== undefined && obj.questions && typeof obj.questions === "object" && !Array.isArray(obj.questions)) {
      const items: ParsedMessage[] = [];
      if (Array.isArray(obj.state)) {
        const parts = extractMessageParts(obj.state);
        items.push({ role: "state", text: parts.text, images: parts.images });
      } else if (typeof obj.state === "string") {
        items.push({ role: "state", text: obj.state, images: [] });
      } else {
        items.push({ role: "state", text: JSON.stringify(obj.state, null, 2), images: [] });
      }
      for (const [qid, rawQuestion] of Object.entries(obj.questions as Record<string, unknown>)) {
        if (rawQuestion && typeof rawQuestion === "object" && !Array.isArray(rawQuestion)) {
          const q = rawQuestion as Record<string, unknown>;
          const lines: string[] = [];
          if (typeof q.type === "string") lines.push(`type: ${q.type}`);
          if (q.instructions !== undefined) {
            lines.push(
              `instructions: ${typeof q.instructions === "string" ? q.instructions : JSON.stringify(q.instructions)}`,
            );
          }
          if (q.criteria !== undefined) {
            lines.push(`criteria: ${JSON.stringify(q.criteria, null, 2)}`);
          }
          items.push({
            role: `question · ${qid}`,
            text: lines.length > 0 ? lines.join("\n") : JSON.stringify(rawQuestion, null, 2),
            images: [],
          });
        } else {
          items.push({ role: `question · ${qid}`, text: JSON.stringify(rawQuestion, null, 2), images: [] });
        }
      }
      return items;
    }
    return null;
  } catch {
    return null;
  }
}

interface ParsedOutput {
  content: string;
  reasoning: string;
  toolCalls: unknown[];
}

function parseOutputBody(raw: string | null): ParsedOutput | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    // 1. 流式合并格式：{ content, reasoning, toolCalls }
    if (typeof obj.content === "string" || typeof obj.reasoning === "string" || Array.isArray(obj.toolCalls)) {
      return {
        content: typeof obj.content === "string" ? obj.content : "",
        reasoning: typeof obj.reasoning === "string" ? obj.reasoning : "",
        toolCalls: Array.isArray(obj.toolCalls) ? obj.toolCalls : [],
      };
    }
    // 2. 非流式 OpenAI ChatCompletion
    if (Array.isArray(obj.choices) && obj.choices[0] && typeof obj.choices[0] === "object") {
      const c0 = obj.choices[0] as Record<string, unknown>;
      const msg = c0.message as Record<string, unknown> | undefined;
      if (msg && typeof msg === "object") {
        return {
          content: extractPartText(msg.content),
          reasoning:
            typeof msg.reasoning_content === "string"
              ? msg.reasoning_content
              : typeof msg.reasoning === "string"
                ? msg.reasoning
                : "",
          toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
        };
      }
      if (typeof c0.text === "string") {
        return { content: c0.text, reasoning: "", toolCalls: [] };
      }
    }
    // 3. Responses API 非流式 output_text
    if (typeof obj.output_text === "string") {
      return { content: obj.output_text, reasoning: "", toolCalls: [] };
    }
    // 4. System One / OpenRouter Decisions API answers
    if (obj.answers && typeof obj.answers === "object" && !Array.isArray(obj.answers)) {
      const lines = Object.entries(obj.answers as Record<string, unknown>).map(([qid, rawAns]) => {
        if (!rawAns || typeof rawAns !== "object" || Array.isArray(rawAns)) {
          return `${qid}: ${JSON.stringify(rawAns)}`;
        }
        const ans = rawAns as Record<string, unknown>;
        const type = typeof ans.type === "string" ? ans.type : "unknown";
        const noulVal = typeof ans.noul === "number" ? ans.noul : typeof ans.probability === "number" ? ans.probability : null;
        if ((type === "noul" || (type === "unknown" && ans.choice === undefined && ans.selected === undefined && ans.score === undefined)) && noulVal !== null) {
          return `[noul] ${qid}: ${(noulVal * 100).toFixed(1)}% (${noulVal})`;
        }
        const choiceVal = ans.choice !== undefined ? ans.choice : ans.selected;
        if (type === "choice" || (type === "unknown" && choiceVal !== undefined)) {
          const conf = typeof ans.confidence === "number" ? ` · 置信度 ${(ans.confidence * 100).toFixed(1)}%` : "";
          const probs =
            ans.probabilities && typeof ans.probabilities === "object"
              ? `\n  probabilities: ${JSON.stringify(ans.probabilities)}`
              : "";
          return `[choice] ${qid}: ${JSON.stringify(choiceVal)}${conf}${probs}`;
        }
        if (type === "score" && typeof ans.score === "number") {
          const conf = typeof ans.confidence === "number" ? ` · 置信度 ${(ans.confidence * 100).toFixed(1)}%` : "";
          const probs =
            ans.probabilities && typeof ans.probabilities === "object"
              ? `\n  probabilities: ${JSON.stringify(ans.probabilities)}`
              : "";
          const legend =
            ans.legend && typeof ans.legend === "object" ? `\n  legend: ${JSON.stringify(ans.legend)}` : "";
          return `[score] ${qid}: ${ans.score}${conf}${probs}${legend}`;
        }
        if (type === "box") {
          const conf = typeof ans.confidence === "number" ? ` · 置信度 ${(ans.confidence * 100).toFixed(1)}%` : "";
          const coords = ans.boxes ?? ans.box ?? ans.coordinate ?? ans;
          return `[box] ${qid}:${conf}\n  ${JSON.stringify(coords)}`;
        }
        return `[${type}] ${qid}: ${JSON.stringify(ans)}`;
      });
      return { content: lines.join("\n\n"), reasoning: "", toolCalls: [] };
    }
    return null;
  } catch {
    return null;
  }
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };
  return (
    <Button type="button" variant="ghost" size="xs" onClick={copy}>
      {copied ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
      {copied ? "已复制" : "复制"}
    </Button>
  );
}

function prettyJson(raw: string | null): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function csvCell(v: string | number | boolean | null | undefined): string {
  const s = v == null ? "" : String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function SortableHead({
  field,
  label,
  align = "left",
  sortBy,
  sortDir,
  onSort,
  className,
}: {
  field: LogSortField;
  label: string;
  align?: "left" | "right";
  sortBy: LogSortField;
  sortDir: LogSortDir;
  onSort: (field: LogSortField) => void;
  className?: string;
}) {
  const active = sortBy === field;
  const Icon = active ? (sortDir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <TableHead className={cn(align === "right" && "text-right", className)}>
      <button
        type="button"
        onClick={() => onSort(field)}
        aria-label={`按${label}排序`}
        className={cn(
          "group inline-flex items-center gap-1 rounded py-1 text-xs font-medium transition-colors hover:text-foreground",
          align === "right" && "ml-auto flex-row-reverse",
          active ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        <span>{label}</span>
        <Icon className={cn("size-3.5 shrink-0", active ? "text-primary" : "opacity-45 group-hover:opacity-85")} />
      </button>
    </TableHead>
  );
}

export default function LogsPage() {
  const [limit, setLimit] = useState("200");
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("all");
  const [keyId, setKeyId] = useState("all");
  const [upId, setUpId] = useState("all");
  const [stream, setStream] = useState("all");
  const [retried, setRetried] = useState("all");
  const [hasBody, setHasBody] = useState("all");
  const [minMs, setMinMs] = useState("0");

  const [modelInput, setModelInput] = useState("");
  const [qInput, setQInput] = useState("");
  const [debouncedModel, setDebouncedModel] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");

  const [timePreset, setTimePreset] = useState<TimePreset>("all");
  const [fromInput, setFromInput] = useState("");
  const [toInput, setToInput] = useState("");

  const [sortBy, setSortBy] = useState<LogSortField>("ts");
  const [sortDir, setSortDir] = useState<LogSortDir>("desc");

  const [selected, setSelected] = useState<LogRow | null>(null);
  const [detail, setDetail] = useState<LogDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [rawInput, setRawInput] = useState(false);
  const [rawOutput, setRawOutput] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedModel(modelInput);
      setDebouncedQ(qInput);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [modelInput, qInput]);

  const applyTimePreset = (preset: Exclude<TimePreset, "custom">) => {
    const { from, to } = computePresetRange(preset);
    setTimePreset(preset);
    setPage(1);
    setFromInput(from);
    setToInput(to);
  };

  const singleDateValue = useMemo(() => {
    if (!fromInput || !toInput) return "";
    if (fromInput.endsWith("T00:00") && toInput.endsWith("T23:59") && fromInput.slice(0, 10) === toInput.slice(0, 10)) {
      return fromInput.slice(0, 10);
    }
    return "";
  }, [fromInput, toInput]);

  const applySingleDate = (dateStr: string) => {
    setPage(1);
    if (!dateStr) {
      setTimePreset("all");
      setFromInput("");
      setToInput("");
      return;
    }
    setTimePreset("custom");
    setFromInput(`${dateStr}T00:00`);
    setToInput(`${dateStr}T23:59`);
  };

  const handleSort = (field: LogSortField) => {
    setPage(1);
    if (sortBy === field) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortBy(field);
      setSortDir(DEFAULT_SORT_DIR[field]);
    }
  };

  const resetAll = () => {
    setLimit("200");
    setPage(1);
    setStatus("all");
    setKeyId("all");
    setUpId("all");
    setStream("all");
    setRetried("all");
    setHasBody("all");
    setMinMs("0");
    setModelInput("");
    setQInput("");
    setDebouncedModel("");
    setDebouncedQ("");
    setTimePreset("all");
    setFromInput("");
    setToInput("");
    setSortBy("ts");
    setSortDir("desc");
  };

  const hasActiveFilters =
    status !== "all" ||
    keyId !== "all" ||
    upId !== "all" ||
    stream !== "all" ||
    retried !== "all" ||
    hasBody !== "all" ||
    minMs !== "0" ||
    modelInput.trim() !== "" ||
    qInput.trim() !== "" ||
    fromInput !== "" ||
    toInput !== "" ||
    sortBy !== "ts" ||
    sortDir !== "desc";

  const limitNum = Number(limit) || 200;
  const offset = (page - 1) * limitNum;
  const fromMs = parseDatetimeInput(fromInput, false);
  const toMs = parseDatetimeInput(toInput, true);

  const params = new URLSearchParams({
    limit,
    offset: String(offset),
    sortBy,
    sortDir,
  });
  if (status !== "all") params.set("status", status);
  if (keyId !== "all") params.set("keyId", keyId);
  if (upId !== "all") params.set("upId", upId);
  if (stream !== "all") params.set("stream", stream);
  if (retried !== "all") params.set("retried", retried);
  if (hasBody !== "all") params.set("hasBody", hasBody);
  if (minMs !== "0") params.set("minMs", minMs);
  if (debouncedModel.trim()) params.set("model", debouncedModel.trim());
  if (debouncedQ.trim()) params.set("q", debouncedQ.trim());
  if (fromMs !== undefined) params.set("from", String(fromMs));
  if (toMs !== undefined) params.set("to", String(toMs));

  const { data, error, loading, reload } = useResource<{
    logs: LogRow[];
    hasMore?: boolean;
    mysqlEnabled?: boolean;
    upstreams?: { id: string; name: string }[];
    keys?: { id: string; name: string }[];
    models?: string[];
  }>(`/api/admin/logs?${params.toString()}`, [], { keepPrevious: true });

  const upstreamMap = useMemo(() => new Map((data?.upstreams ?? []).map((u) => [u.id, u.name])), [data?.upstreams]);
  const keyMap = useMemo(() => new Map((data?.keys ?? []).map((k) => [k.id, k.name])), [data?.keys]);
  const upstreamName = (id: string) => (id ? (upstreamMap.get(id) ?? id) : "—");
  const keyName = (id: string) => (id ? (keyMap.get(id) ?? id) : "—");

  const logs = useMemo(() => data?.logs ?? [], [data?.logs]);
  const hasMore = Boolean(data?.hasMore);

  const summary = useMemo(() => {
    let ok = 0;
    let err = 0;
    let pt = 0;
    let ct = 0;
    let cachedPt = 0;
    let cost = 0;
    let hasCost = false;
    let ttftSum = 0;
    let ttftN = 0;
    let msSum = 0;
    for (const l of logs) {
      if (l.status >= 400 || l.err) err += 1;
      else ok += 1;
      pt += l.pt;
      ct += l.ct;
      cachedPt += l.cachedPt ?? 0;
      if (l.cost != null) {
        cost += l.cost;
        hasCost = true;
      }
      if (l.ttftMs > 0) {
        ttftSum += l.ttftMs;
        ttftN += 1;
      }
      msSum += l.ms;
    }
    return {
      count: logs.length,
      ok,
      err,
      pt,
      ct,
      cachedPt,
      cost,
      hasCost,
      avgTtft: ttftN > 0 ? Math.round(ttftSum / ttftN) : 0,
      avgMs: logs.length > 0 ? Math.round(msSum / logs.length) : 0,
    };
  }, [logs]);

  const exportCsv = () => {
    if (logs.length === 0) {
      toast.info("当前没有可导出的日志");
      return;
    }
    const header = [
      "时间",
      "ID",
      "模型",
      "上游",
      "下游Key",
      "状态",
      "流式",
      "输入Token",
      "缓存Token",
      "输出Token",
      "费用(元)",
      "首字耗时(ms)",
      "总耗时(ms)",
      "重试次数",
      "错误信息",
    ];
    const rows = logs.map((l) => [
      csvCell(formatTime(l.ts)),
      csvCell(l.id ?? ""),
      csvCell(l.model),
      csvCell(upstreamName(l.upId)),
      csvCell(keyName(l.keyId)),
      csvCell(l.status),
      csvCell(l.stream ? "是" : "否"),
      csvCell(l.pt),
      csvCell(l.cachedPt ?? 0),
      csvCell(l.ct),
      csvCell(l.cost != null ? l.cost.toFixed(6) : ""),
      csvCell(l.ttftMs),
      csvCell(l.ms),
      csvCell(l.retries),
      csvCell(l.err ?? ""),
    ]);
    const csv = "\uFEFF" + [header.map(csvCell).join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `request-logs-p${page}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const openDetail = async (log: LogRow) => {
    if (!log.id) return;
    setSelected(log);
    setDetail(null);
    setDetailError(null);
    setRawInput(false);
    setRawOutput(false);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/admin/logs/${encodeURIComponent(log.id)}`);
      const json = (await res.json()) as { detail?: LogDetail; error?: string };
      if (!res.ok || !json.detail) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      setDetail(json.detail);
    } catch (err) {
      setDetailError((err as Error).message);
    } finally {
      setDetailLoading(false);
    }
  };

  const parsedInput = detail ? parseInputMessages(detail.req) : null;
  const parsedOutput = detail ? parseOutputBody(detail.resp) : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-xl font-semibold">请求日志</h1>
          <p className="text-sm text-muted-foreground">
            {data?.mysqlEnabled
              ? "已启用 MySQL 元数据索引，请求与响应正文按日期小时压缩归档在本地文件（永不自动删除），点击带「查看」标识的请求行可查看详情。"
              : "当前使用本地 JSONL 元数据日志，开启正文记录后请求与响应正文同样按日期小时压缩归档在本地文件（永不自动删除）。"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {hasActiveFilters ? (
            <Button type="button" variant="outline" size="sm" onClick={resetAll}>
              <RotateCcw className="size-3.5" />
              重置筛选
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={exportCsv} disabled={logs.length === 0}>
            <Download className="size-3.5" />
            导出 CSV
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={reload} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
        </div>
      </div>

      <Card size="sm">
        <CardContent className="flex flex-col gap-3">
          {/* 时间范围行 */}
          <div className="flex flex-col gap-2.5 border-b pb-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs font-medium text-muted-foreground">时间段：</span>
              {TIME_PRESETS.map((p) => (
                <Button
                  key={p.id}
                  type="button"
                  size="xs"
                  variant={timePreset === p.id ? "default" : "outline"}
                  onClick={() => applyTimePreset(p.id)}
                >
                  {p.label}
                </Button>
              ))}
            </div>
            <div className="grid gap-2.5 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="log-date" className="text-xs text-muted-foreground">
                  按日期快速选择
                </Label>
                <Input
                  id="log-date"
                  type="date"
                  value={singleDateValue}
                  onChange={(e) => applySingleDate(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="log-from" className="text-xs text-muted-foreground">
                  开始时间
                </Label>
                <Input
                  id="log-from"
                  type="datetime-local"
                  value={fromInput}
                  onChange={(e) => {
                    setTimePreset("custom");
                    setFromInput(e.target.value);
                    setPage(1);
                  }}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="log-to" className="text-xs text-muted-foreground">
                  结束时间
                </Label>
                <Input
                  id="log-to"
                  type="datetime-local"
                  value={toInput}
                  onChange={(e) => {
                    setTimePreset("custom");
                    setToInput(e.target.value);
                    setPage(1);
                  }}
                />
              </div>
            </div>
          </div>

          {/* 业务条件筛选 */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
            <div className="flex flex-col gap-1">
              <Label htmlFor="log-status" className="text-xs text-muted-foreground">
                状态
              </Label>
              <Select
                value={status}
                onValueChange={(v) => {
                  setStatus(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-status" className="w-full">
                  <SelectValue>{STATUS_LABELS[status] ?? status}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="ok">成功 (2xx)</SelectItem>
                  <SelectItem value="error">全部失败</SelectItem>
                  <SelectItem value="429">429 限流</SelectItem>
                  <SelectItem value="4xx">4xx 错误</SelectItem>
                  <SelectItem value="5xx">5xx 错误</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-model" className="text-xs text-muted-foreground">
                模型（模糊匹配）
              </Label>
              <Input
                id="log-model"
                list="log-models-list"
                value={modelInput}
                onChange={(e) => setModelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    setDebouncedModel(modelInput);
                    setPage(1);
                  }
                }}
                placeholder="输入模型名关键词"
              />
              <datalist id="log-models-list">
                {(data?.models ?? []).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-key" className="text-xs text-muted-foreground">
                下游 Key
              </Label>
              <Select
                value={keyId}
                onValueChange={(v) => {
                  setKeyId(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-key" className="w-full">
                  <SelectValue>{keyId === "all" ? "全部" : keyName(keyId)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  {(data?.keys ?? []).map((k) => (
                    <SelectItem key={k.id} value={k.id}>
                      {k.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-up" className="text-xs text-muted-foreground">
                上游
              </Label>
              <Select
                value={upId}
                onValueChange={(v) => {
                  setUpId(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-up" className="w-full">
                  <SelectValue>{upId === "all" ? "全部" : upstreamName(upId)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  {(data?.upstreams ?? []).map((u) => (
                    <SelectItem key={u.id} value={u.id}>
                      {u.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="col-span-2 flex flex-col gap-1 sm:col-span-1">
              <Label htmlFor="log-q" className="text-xs text-muted-foreground">
                关键词（错误 / ID / Trace）
              </Label>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="log-q"
                  className="pl-8"
                  value={qInput}
                  onChange={(e) => setQInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      setDebouncedQ(qInput);
                      setPage(1);
                    }
                  }}
                  placeholder="错误信息 / 日志 ID / Trace ID"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-stream" className="text-xs text-muted-foreground">
                请求模式
              </Label>
              <Select
                value={stream}
                onValueChange={(v) => {
                  setStream(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-stream" className="w-full">
                  <SelectValue>{STREAM_LABELS[stream] ?? stream}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="true">流式</SelectItem>
                  <SelectItem value="false">非流式</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-retried" className="text-xs text-muted-foreground">
                重试状态
              </Label>
              <Select
                value={retried}
                onValueChange={(v) => {
                  setRetried(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-retried" className="w-full">
                  <SelectValue>{RETRIED_LABELS[retried] ?? retried}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="yes">发生重试</SelectItem>
                  <SelectItem value="no">未重试</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-body" className="text-xs text-muted-foreground">
                正文归档
              </Label>
              <Select
                value={hasBody}
                onValueChange={(v) => {
                  setHasBody(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-body" className="w-full">
                  <SelectValue>{BODY_LABELS[hasBody] ?? hasBody}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="true">有正文</SelectItem>
                  <SelectItem value="false">无正文</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-minms" className="text-xs text-muted-foreground">
                耗时下限
              </Label>
              <Select
                value={minMs}
                onValueChange={(v) => {
                  setMinMs(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-minms" className="w-full">
                  <SelectValue>{MIN_MS_LABELS[minMs] ?? minMs}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">不限</SelectItem>
                  <SelectItem value="1000">≥ 1s</SelectItem>
                  <SelectItem value="3000">≥ 3s</SelectItem>
                  <SelectItem value="5000">≥ 5s</SelectItem>
                  <SelectItem value="10000">≥ 10s</SelectItem>
                  <SelectItem value="30000">≥ 30s</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor="log-limit" className="text-xs text-muted-foreground">
                每页条数
              </Label>
              <Select
                value={limit}
                onValueChange={(v) => {
                  setLimit(String(v));
                  setPage(1);
                }}
              >
                <SelectTrigger id="log-limit" className="w-full">
                  <SelectValue>{limit} 条</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {LIMIT_OPTIONS.map((opt) => (
                    <SelectItem key={opt} value={opt}>
                      {opt} 条
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      {error ? (
        <Card>
          <CardHeader>
            <CardTitle>加载失败</CardTitle>
            <CardDescription>{error}</CardDescription>
          </CardHeader>
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            <span>
              当前 <strong className="font-medium text-foreground">{summary.count}</strong> 条
              {hasMore ? "（还有更多）" : ""}
            </span>
            <span>
              成功 <span className="text-emerald-600 dark:text-emerald-400">{summary.ok}</span> / 失败{" "}
              <span className={summary.err > 0 ? "font-medium text-destructive" : undefined}>{summary.err}</span>
            </span>
            <span>
              输入 {formatNumber(summary.pt)}
              {summary.cachedPt > 0 ? `（含缓存 ${formatNumber(summary.cachedPt)}）` : ""} / 输出{" "}
              {formatNumber(summary.ct)}
            </span>
            {summary.hasCost ? <span>预估费用 {formatCost(summary.cost)}</span> : null}
            <span>
              平均首字 {formatMs(summary.avgTtft)} · 平均耗时 {formatMs(summary.avgMs)}
            </span>
          </div>
          {loading ? <span className="text-xs text-muted-foreground">更新中…</span> : null}
        </div>

        <CardContent className={cn("px-0 transition-opacity", loading && logs.length > 0 && "opacity-60")}>
          <Table>
            <TableHeader>
              <TableRow>
                <SortableHead field="ts" label="时间" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} className="pl-4" />
                <SortableHead field="model" label="模型" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="status" label="状态" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="pt" label="输入" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="ct" label="输出" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="cost" label="费用" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="ttftMs" label="首字" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="ms" label="耗时" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <SortableHead field="retries" label="重试" align="right" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} />
                <TableHead className="pr-4 text-right text-xs">正文</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {logs.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={10} className="py-8 text-center text-sm text-muted-foreground">
                    {loading ? "加载中…" : "没有匹配的请求"}
                  </TableCell>
                </TableRow>
              ) : (
                logs.map((log, index) => {
                  const failed = log.status >= 400 || Boolean(log.err);
                  const canView = Boolean(log.id && log.hasBody);
                  return (
                    <TableRow
                      key={log.id ?? `${log.ts}-${index}`}
                      className={canView ? "cursor-pointer hover:bg-muted/50" : undefined}
                      onClick={canView ? () => openDetail(log) : undefined}
                    >
                      <TableCell className="pl-4 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                        {formatTime(log.ts)}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="font-mono text-xs">{log.model || "—"}</span>
                          <span
                            className="text-[11px] text-muted-foreground"
                            title={`${log.upId || "—"} · ${log.keyId}`}
                          >
                            {upstreamName(log.upId)} · {keyName(log.keyId)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <span className={failed ? "text-xs font-medium text-destructive" : "text-xs text-muted-foreground"}>
                          {log.status}
                          {log.stream ? " · 流式" : ""}
                        </span>
                        {log.err ? (
                          <div className="max-w-[220px] truncate text-[11px] text-destructive" title={log.err}>
                            {log.err}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {formatNumber(log.pt)}
                        {log.cachedPt ? (
                          <span className="ml-1 text-[10px] text-muted-foreground">({formatNumber(log.cachedPt)}缓)</span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{formatNumber(log.ct)}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {log.cost != null ? (
                          <span className={log.pt === 0 && log.ct === 0 ? "text-muted-foreground" : undefined}>
                            {formatCost(log.cost)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{formatMs(log.ttftMs)}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{formatMs(log.ms)}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                        {log.retries || "—"}
                      </TableCell>
                      <TableCell className="pr-4 text-right">
                        {canView ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              void openDetail(log);
                            }}
                          >
                            <Eye className="size-3.5" />
                            查看
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>

        {page > 1 || hasMore ? (
          <div className="flex items-center justify-between border-t px-4 py-2.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
              第 {page} 页{logs.length > 0 ? `（第 ${offset + 1} – ${offset + logs.length} 条）` : ""}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="size-3.5" />
                上一页
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!hasMore || loading}
                onClick={() => setPage((p) => p + 1)}
              >
                下一页
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : null}
      </Card>

      <Dialog open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2 font-mono text-sm">
              <span>{selected?.model || "请求详情"}</span>
              {selected ? (
                <Badge variant={selected.status >= 400 || selected.err ? "destructive" : "secondary"}>
                  HTTP {selected.status}
                </Badge>
              ) : null}
              {detail?.truncated ? <Badge variant="outline">已截断</Badge> : null}
            </DialogTitle>
            {selected ? (
              <DialogDescription className="text-xs tabular-nums">
                {formatTime(selected.ts)} · 上游 {upstreamName(selected.upId)} · Key {keyName(selected.keyId)} · 输入{" "}
                {formatNumber(selected.pt)}
                {selected.cachedPt ? `（缓存 ${formatNumber(selected.cachedPt)}）` : ""} / 输出{" "}
                {formatNumber(selected.ct)}
                {selected.cost != null ? ` · 费用 ${formatCost(selected.cost)}` : ""} · 首字 {formatMs(selected.ttftMs)} / 耗时 {formatMs(selected.ms)}
              </DialogDescription>
            ) : null}
            {selected?.traceId || selected?.id ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground font-mono">
                {selected.id ? (
                  <span className="inline-flex items-center gap-1">
                    Log ID: {selected.id}
                    <CopyButton text={selected.id} />
                  </span>
                ) : null}
                {selected.traceId ? (
                  <span className="inline-flex items-center gap-1">
                    Trace ID: {selected.traceId}
                    <CopyButton text={selected.traceId} />
                  </span>
                ) : null}
              </div>
            ) : null}
          </DialogHeader>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto pr-1">
            {selected?.err ? (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-xs text-destructive break-all">
                {selected.err}
              </div>
            ) : null}

            {detailLoading ? <p className="py-8 text-center text-sm text-muted-foreground">正在加载正文…</p> : null}
            {detailError ? <p className="py-4 text-sm text-destructive">{detailError}</p> : null}

            {detail ? (
              <>
                <section className="flex flex-col gap-2 rounded-lg border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">输入</span>
                    <div className="flex items-center gap-1">
                      {parsedInput ? (
                        <Button type="button" variant="ghost" size="xs" onClick={() => setRawInput((v) => !v)}>
                          <Code2 className="size-3.5" />
                          {rawInput ? "结构化视图" : "原始 JSON"}
                        </Button>
                      ) : null}
                      {detail.req ? <CopyButton text={prettyJson(detail.req)} /> : null}
                    </div>
                  </div>
                  {!detail.req ? (
                    <p className="text-xs text-muted-foreground">无请求输入正文</p>
                  ) : rawInput || !parsedInput ? (
                    <pre className="max-h-72 overflow-auto rounded bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap break-all">
                      {prettyJson(detail.req)}
                    </pre>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {parsedInput.map((m, i) => (
                        <div key={i} className="rounded bg-muted/50 p-2.5">
                          <div className="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">{m.role}</div>
                          {m.text ? (
                            <pre className="font-sans text-xs whitespace-pre-wrap break-words">{m.text}</pre>
                          ) : m.images.length === 0 ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : null}
                          {m.images.length > 0 ? (
                            <div className="mt-2 flex flex-wrap gap-2">
                              {m.images.map((src, imgIdx) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  key={imgIdx}
                                  src={src}
                                  alt={`输入图片 ${imgIdx + 1}`}
                                  className="max-h-48 max-w-full rounded border bg-background object-contain"
                                />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="flex flex-col gap-2 rounded-lg border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">输出</span>
                    <div className="flex items-center gap-1">
                      {parsedOutput ? (
                        <Button type="button" variant="ghost" size="xs" onClick={() => setRawOutput((v) => !v)}>
                          <Code2 className="size-3.5" />
                          {rawOutput ? "结构化视图" : "原始 JSON"}
                        </Button>
                      ) : null}
                      {detail.resp ? <CopyButton text={prettyJson(detail.resp)} /> : null}
                    </div>
                  </div>
                  {!detail.resp ? (
                    <p className="text-xs text-muted-foreground">无响应输出正文</p>
                  ) : rawOutput || !parsedOutput ? (
                    <pre className="max-h-80 overflow-auto rounded bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap break-all">
                      {prettyJson(detail.resp)}
                    </pre>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {parsedOutput.reasoning ? (
                        <details className="rounded border bg-muted/30 p-2.5">
                          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                            思考过程（{parsedOutput.reasoning.length} 字符）
                          </summary>
                          <pre className="mt-2 font-sans text-xs whitespace-pre-wrap break-words text-muted-foreground">
                            {parsedOutput.reasoning}
                          </pre>
                        </details>
                      ) : null}
                      {parsedOutput.content ? (
                        <div className="rounded bg-muted/50 p-2.5">
                          <pre className="font-sans text-xs whitespace-pre-wrap break-words">{parsedOutput.content}</pre>
                        </div>
                      ) : null}
                      {parsedOutput.toolCalls.length > 0 ? (
                        <div className="rounded bg-muted/50 p-2.5">
                          <div className="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">Tool Calls</div>
                          <pre className="overflow-auto font-mono text-xs whitespace-pre-wrap break-all">
                            {JSON.stringify(parsedOutput.toolCalls, null, 2)}
                          </pre>
                        </div>
                      ) : null}
                      {!parsedOutput.reasoning && !parsedOutput.content && parsedOutput.toolCalls.length === 0 ? (
                        <p className="text-xs text-muted-foreground">空输出</p>
                      ) : null}
                    </div>
                  )}
                </section>
              </>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
