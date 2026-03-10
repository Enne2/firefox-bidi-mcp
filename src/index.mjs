#!/usr/bin/env node
import net from "node:net";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

function encodeWebSocketFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  const chunks = [Buffer.from([0x81])];

  if (payload.length < 126) {
    chunks.push(Buffer.from([0x80 | payload.length]));
  } else if (payload.length < 65536) {
    const header = Buffer.alloc(3);
    header[0] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 1);
    chunks.push(header);
  } else {
    const header = Buffer.alloc(9);
    header[0] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 1);
    chunks.push(header);
  }

  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i % 4];
  }

  return Buffer.concat([...chunks, mask, masked]);
}

function tryDecodeWebSocketFrame(buffer) {
  if (buffer.length < 2) {
    return null;
  }

  const first = buffer[0];
  const second = buffer[1];
  const opcode = first & 0x0f;
  const isMasked = (second & 0x80) !== 0;
  let offset = 2;
  let payloadLength = second & 0x7f;

  if (payloadLength === 126) {
    if (buffer.length < offset + 2) {
      return null;
    }
    payloadLength = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLength === 127) {
    if (buffer.length < offset + 8) {
      return null;
    }
    payloadLength = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }

  let mask;
  if (isMasked) {
    if (buffer.length < offset + 4) {
      return null;
    }
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buffer.length < offset + payloadLength) {
    return null;
  }

  const payload = Buffer.from(buffer.subarray(offset, offset + payloadLength));
  if (isMasked && mask) {
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= mask[i % 4];
    }
  }

  return {
    opcode,
    payload,
    bytesConsumed: offset + payloadLength,
  };
}

function flattenContexts(contexts, depth = 0) {
  const output = [];
  for (const context of contexts ?? []) {
    output.push({
      context: context.context,
      url: context.url,
      parent: context.parent ?? null,
      userContext: context.userContext,
      clientWindow: context.clientWindow,
      depth,
      children: context.children?.length ?? 0,
    });
    output.push(...flattenContexts(context.children ?? [], depth + 1));
  }
  return output;
}

function remoteValueToJson(value) {
  if (!value || typeof value !== "object") {
    return value;
  }

  if ("value" in value && ["string", "number", "boolean", "undefined", "null"].includes(value.type)) {
    return value.value;
  }

  if (value.type === "null") {
    return null;
  }

  if (value.type === "undefined") {
    return undefined;
  }

  if (value.type === "array") {
    return (value.value ?? []).map(remoteValueToJson);
  }

  if (value.type === "object") {
    return Object.fromEntries((value.value ?? []).map(([key, inner]) => [key, remoteValueToJson(inner)]));
  }

  return value;
}

class FirefoxBiDiClient {
  constructor(wsUrl) {
    this.wsUrl = new URL(wsUrl);
    this.socket = null;
    this.handshakeBuffer = Buffer.alloc(0);
    this.messageBuffer = Buffer.alloc(0);
    this.pending = new Map();
    this.nextId = 1;
    this.sessionId = null;
    this.connected = false;
    this.activeContext = null;
  }

  async ensureConnected() {
    if (this.connected && this.socket && !this.socket.destroyed && this.sessionId) {
      return;
    }

    await this.connect();
    try {
      const session = await this.sendCommand("session.new", {
        capabilities: { alwaysMatch: {} },
      });
      this.sessionId = session.sessionId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Maximum number of active sessions")) {
        throw new Error(
          "Firefox Remote Agent already has an active BiDi session. Close the other client or restart Firefox with --remote-debugging-port=9222."
        );
      }
      throw error;
    }
  }

  async connect() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }

    const port = Number(this.wsUrl.port || 80);
    const host = this.wsUrl.hostname;
    const path = `${this.wsUrl.pathname}${this.wsUrl.search}`;
    const key = crypto.randomBytes(16).toString("base64");

    this.handshakeBuffer = Buffer.alloc(0);
    this.messageBuffer = Buffer.alloc(0);
    this.pending.clear();

    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      let settled = false;

      const fail = (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };

      socket.once("error", fail);
      socket.setTimeout(5000, () => fail(new Error("Firefox BiDi socket timeout")));

      socket.on("data", (chunk) => {
        if (this.connected) {
          this.handleSocketData(chunk);
          return;
        }

        this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
        const marker = this.handshakeBuffer.indexOf("\r\n\r\n");
        if (marker === -1) {
          return;
        }

        const headerText = this.handshakeBuffer.subarray(0, marker).toString("utf8");
        if (!headerText.startsWith("HTTP/1.1 101")) {
          fail(new Error(`BiDi handshake failed: ${headerText.split("\r\n")[0]}`));
          socket.destroy();
          return;
        }

        this.connected = true;
        this.socket = socket;
        socket.setTimeout(0);
        socket.removeListener("error", fail);
        socket.on("error", (error) => this.rejectAll(error));
        socket.on("close", () => {
          this.connected = false;
          this.socket = null;
          this.sessionId = null;
          this.rejectAll(new Error("Firefox BiDi socket closed"));
        });

        const remaining = this.handshakeBuffer.subarray(marker + 4);
        this.handshakeBuffer = Buffer.alloc(0);
        if (remaining.length) {
          this.handleSocketData(remaining);
        }

        if (!settled) {
          settled = true;
          resolve();
        }
      });

      socket.on("connect", () => {
        const request = [
          `GET ${path || "/session"} HTTP/1.1`,
          `Host: ${host}:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Protocol: webdriver-bidi",
          "",
          "",
        ].join("\r\n");
        socket.write(request);
      });
    });
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  handleSocketData(chunk) {
    this.messageBuffer = Buffer.concat([this.messageBuffer, chunk]);

    while (true) {
      const frame = tryDecodeWebSocketFrame(this.messageBuffer);
      if (!frame) {
        return;
      }

      this.messageBuffer = this.messageBuffer.subarray(frame.bytesConsumed);
      if (frame.opcode !== 1) {
        continue;
      }

      let message;
      try {
        message = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        continue;
      }

      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);

        if (message.type === "error") {
          pending.reject(new Error(message.message || message.error || "Unknown BiDi error"));
        } else {
          pending.resolve(message.result);
        }
      }
    }
  }

  async sendCommand(method, params = {}) {
    await this.ensureConnectedBase();
    const id = this.nextId;
    this.nextId += 1;

    const payload = { id, method, params };
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });

    this.socket.write(encodeWebSocketFrame(JSON.stringify(payload)));
    return await promise;
  }

  async ensureConnectedBase() {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      await this.connect();
    }
  }

  async initSession() {
    await this.ensureConnected();
    return { sessionId: this.sessionId };
  }

  async requireSession() {
    if (!this.connected || !this.socket || this.socket.destroyed || !this.sessionId) {
      throw new Error(
        "No active BiDi session. Call firefox_bidi_open_session first and close it later with firefox_bidi_close_session."
      );
    }
  }

  async listTabsInSession() {
    const result = await this.sendCommand("browsingContext.getTree", {});
    const flat = flattenContexts(result.contexts ?? []).filter((item) => item.parent === null);

    const enriched = [];
    for (const item of flat) {
      let title = "";
      try {
        const evaluation = await this.sendCommand("script.evaluate", {
          expression: "document.title",
          target: { context: item.context },
          awaitPromise: true,
          resultOwnership: "none",
        });
        title = String(remoteValueToJson(evaluation.result));
      } catch {
        title = "";
      }
      enriched.push({ ...item, title });
    }

    if (!this.activeContext && enriched.length) {
      this.activeContext = enriched[0].context;
    }

    return enriched;
  }

  async close() {
    if (!this.socket || this.socket.destroyed) {
      return;
    }

    try {
      if (this.sessionId) {
        await this.sendCommand("session.end", {});
      }
    } catch {
      // Ignore shutdown errors.
    }

    this.sessionId = null;
    this.connected = false;
    this.messageBuffer = Buffer.alloc(0);
    this.handshakeBuffer = Buffer.alloc(0);
    this.socket.destroy();
    this.socket = null;
  }

  async listTabs() {
    await this.requireSession();
    return await this.listTabsInSession();
  }

  async useContext(context) {
    await this.requireSession();
    await this.sendCommand("browsingContext.activate", { context });
    this.activeContext = context;
    return context;
  }

  async navigate(url, context) {
    await this.requireSession();
    const targetContext = context || this.activeContext || (await this.listTabsInSession())[0]?.context;
    if (!targetContext) {
      throw new Error("No Firefox tab available");
    }
    const result = await this.sendCommand("browsingContext.navigate", {
      context: targetContext,
      url,
      wait: "complete",
    });
    this.activeContext = targetContext;
    return { context: targetContext, ...result };
  }

  async evaluate(expression, context) {
    await this.requireSession();
    const targetContext = context || this.activeContext || (await this.listTabsInSession())[0]?.context;
    if (!targetContext) {
      throw new Error("No Firefox tab available");
    }
    const result = await this.sendCommand("script.evaluate", {
      expression,
      target: { context: targetContext },
      awaitPromise: true,
      resultOwnership: "none",
    });
    return {
      context: targetContext,
      result: remoteValueToJson(result.result),
      raw: result.result,
    };
  }

  async screenshot(context) {
    await this.requireSession();
    const targetContext = context || this.activeContext || (await this.listTabsInSession())[0]?.context;
    if (!targetContext) {
      throw new Error("No Firefox tab available");
    }
    const result = await this.sendCommand("browsingContext.captureScreenshot", {
      context: targetContext,
    });
    return {
      context: targetContext,
      data: result.data,
      mimeType: "image/png",
    };
  }
}

const client = new FirefoxBiDiClient(process.env.FIREFOX_BIDI_WS_URL || "ws://127.0.0.1:9222/session");

const TOOLS = [
  {
    name: "firefox_bidi_open_session",
    description: "Open and keep a Firefox WebDriver BiDi session alive for subsequent tool calls.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "firefox_bidi_close_session",
    description: "Close the current Firefox WebDriver BiDi session.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "firefox_bidi_list_tabs",
    description: "List top-level tabs from an already opened Firefox started with --remote-debugging-port.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "firefox_bidi_select_tab",
    description: "Activate a Firefox tab by its browsing context id.",
    inputSchema: {
      type: "object",
      properties: {
        context: {
          type: "string",
          description: "Firefox browsing context id",
        },
      },
      required: ["context"],
    },
  },
  {
    name: "firefox_bidi_navigate",
    description: "Navigate the selected Firefox tab, or a specific context, to a URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Destination URL",
        },
        context: {
          type: "string",
          description: "Optional browsing context id",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "firefox_bidi_evaluate",
    description: "Run JavaScript in the selected Firefox tab and return the evaluation result.",
    inputSchema: {
      type: "object",
      properties: {
        expression: {
          type: "string",
          description: "JavaScript expression to evaluate",
        },
        context: {
          type: "string",
          description: "Optional browsing context id",
        },
      },
      required: ["expression"],
    },
  },
  {
    name: "firefox_bidi_screenshot",
    description: "Capture a screenshot from the selected Firefox tab or a specific context.",
    inputSchema: {
      type: "object",
      properties: {
        context: {
          type: "string",
          description: "Optional browsing context id",
        },
      },
    },
  },
];

const server = new Server(
  {
    name: "firefox-bidi-mcp",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};

  try {
    switch (name) {
      case "firefox_bidi_open_session": {
        const session = await client.initSession();
        const tabs = await client.listTabsInSession();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ...session, activeContext: client.activeContext, tabs }, null, 2),
            },
          ],
          isError: false,
        };
      }
      case "firefox_bidi_close_session": {
        await client.close();
        return {
          content: [{ type: "text", text: "Firefox BiDi session closed" }],
          isError: false,
        };
      }
      case "firefox_bidi_list_tabs": {
        const tabs = await client.listTabs();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(tabs, null, 2),
            },
          ],
          isError: false,
        };
      }
      case "firefox_bidi_select_tab": {
        const context = await client.useContext(args.context);
        return {
          content: [{ type: "text", text: `Selected tab ${context}` }],
          isError: false,
        };
      }
      case "firefox_bidi_navigate": {
        const result = await client.navigate(args.url, args.context);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      }
      case "firefox_bidi_evaluate": {
        const result = await client.evaluate(args.expression, args.context);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      }
      case "firefox_bidi_screenshot": {
        const image = await client.screenshot(args.context);
        return {
          content: [
            { type: "text", text: `Captured screenshot from ${image.context}` },
            { type: "image", data: image.data, mimeType: image.mimeType },
          ],
          isError: false,
        };
      }
      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: error instanceof Error ? error.message : String(error),
        },
      ],
      isError: true,
    };
  }
});

export { FirefoxBiDiClient };

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function shutdown() {
  await client.close();
}

process.on("SIGINT", () => {
  shutdown().finally(() => process.exit(0));
});

process.on("SIGTERM", () => {
  shutdown().finally(() => process.exit(0));
});

process.on("exit", () => {
  if (client.socket && !client.socket.destroyed) {
    client.socket.destroy();
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
