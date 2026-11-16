import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { scrapeUrlToMarkdown } from "./engine.js";

const server = Fastify({
  logger: {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
      },
    },
  },
});

// Register CORS for frontend & API clients
await server.register(cors, {
  origin: "*",
  methods: ["GET", "POST"],
});

// Basic rate limiting to prevent abuse
await server.register(rateLimit, {
  max: 100,
  timeWindow: "1 minute",
});

// Health check endpoint
server.get("/health", async () => {
  return {
    status: "healthy",
    service: "MarkScrape API",
    version: "1.0.0",
    uptime: process.uptime(),
  };
});

interface ScrapeBody {
  url: string;
}

// Main Scrape Endpoint
server.post<{ Body: ScrapeBody }>("/v1/scrape", async (request, reply) => {
  const { url } = request.body || {};

  if (!url) {
    return reply.status(400).send({
      success: false,
      error: "Missing required field: 'url'. Please provide a valid web address.",
    });
  }

  // Optional: Check API Key header
  const authHeader = request.headers["authorization"] || request.headers["x-api-key"];
  // For MVP development, allow requests with or without key
  const apiKey = typeof authHeader === "string" ? authHeader.replace("Bearer ", "") : "anonymous";

  server.log.info({ url, apiKey }, "Scraping request received");

  const result = await scrapeUrlToMarkdown(url);

  if (!result.success) {
    return reply.status(422).send(result);
  }

  return reply.send(result);
});

// Start the server
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || "0.0.0.0";

try {
  await server.listen({ port: PORT, host: HOST });
  console.log(`\n🚀 MarkScrape API is running on http://localhost:${PORT}`);
  console.log(`📖 Endpoint: POST http://localhost:${PORT}/v1/scrape`);
} catch (err) {
  server.log.error(err);
  process.exit(1);
}
