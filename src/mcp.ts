#!/usr/bin/env node
// Redirect all console output to stderr — stdout is the JSON-RPC protocol channel
const _origLog = console.log.bind(console);
console.log = (...args: unknown[]) => console.error(...args);

import readline from "node:readline";
import { scrapeUrlToMarkdown, mapSiteUrls, generateLlmsTxt } from "./engine.js";

const TOOLS = [
  {
    name: "markscrape_scrape",
    description: "Scrape a public webpage or PDF into clean GFM Markdown, with optional section filtering, maxTokens cap, diff tracking, and renderJs.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public HTTP/HTTPS URL to scrape" },
        renderJs: { type: "boolean", description: "Use headless browser for JS SPAs (default false)" },
        section: { type: "string", description: "Extract only the heading section matching this query" },
        maxTokens: { type: "number", description: "Trim output cleanly to fit within this token budget" },
        diff: { type: "boolean", description: "Compare against previous snapshot and return added/removed lines" },
      },
      required: ["url"],
    },
  },
  {
    name: "markscrape_map",
    description: "Discover same-domain URLs on a website via sitemap.xml and page links.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Root URL to map" },
        limit: { type: "number", description: "Max URLs to return (default 50, max 500)" },
      },
      required: ["url"],
    },
  },
  {
    name: "markscrape_llms_txt",
    description: "Auto-generate standard llms.txt index and combined Markdown for a documentation site (max 25 pages).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Root URL of the site" },
        limit: { type: "number", description: "Max pages to include (default 10, max 25)" },
      },
      required: ["url"],
    },
  },
];

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req: any): Promise<void> {
  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) return;

  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "markscrape-mcp", version: "1.0.0" },
      },
    });
  }

  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      let data: unknown;
      if (name === "markscrape_scrape") {
        data = await scrapeUrlToMarkdown(String(args.url || ""), {
          formats: ["markdown", "toc", "metadata"],
          renderJs: Boolean(args.renderJs),
          section: args.section,
          maxTokens: args.maxTokens,
          diff: Boolean(args.diff),
        });
      } else if (name === "markscrape_map") {
        data = await mapSiteUrls(String(args.url || ""), Number(args.limit) || 50);
      } else if (name === "markscrape_llms_txt") {
        data = await generateLlmsTxt(String(args.url || ""), Number(args.limit) || 10);
      } else {
        return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
      // Surface engine-level failures as MCP errors
      const isErr = data !== null && typeof data === "object" && (data as any).success === false;
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: isErr,
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      });
    } catch (err: any) {
      return send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: err.message || "Tool execution failed" }] },
      });
    }
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: unknown;
  try {
    req = JSON.parse(trimmed);
  } catch {
    // Malformed JSON — return JSON-RPC parse error
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } });
    return;
  }
  if (req === null || typeof req !== "object") {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  void handleRequest(req as Record<string, unknown>);
});
