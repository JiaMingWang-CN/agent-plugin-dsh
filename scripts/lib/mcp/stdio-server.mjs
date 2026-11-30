import process from "node:process";

const PROTOCOL_VERSION = "2024-11-05";

export class McpStdioServer {
  constructor({ name, version = "0.4.0", tools = [] }) {
    this.name = name;
    this.version = version;
    this.tools = new Map();
    this.useContentLength = false;
    this.buffer = Buffer.alloc(0);
    this.inFlight = 0;
    this.stdinEnded = false;

    for (const tool of tools) {
      this.registerTool(tool);
    }
  }

  registerTool(tool) {
    this.tools.set(tool.name, tool);
  }

  #sendFrame(frame) {
    const json = JSON.stringify(frame);
    if (this.useContentLength) {
      const len = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  #sendResult(id, result) {
    this.#sendFrame({ jsonrpc: "2.0", id, result });
  }

  #sendError(id, code, message) {
    this.#sendFrame({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async #handleMessage(frame) {
    const { id, method, params = {} } = frame;
    if (!method) {
      return;
    }

    if (method === "notifications/initialized") {
      return;
    }

    if (method === "initialize") {
      this.#sendResult(id, {
        protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: this.name,
          version: this.version
        }
      });
      return;
    }

    if (method === "ping") {
      this.#sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      const tools = Array.from(this.tools.values()).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {})
      }));
      this.#sendResult(id, { tools });
      return;
    }

    if (method === "tools/call") {
      const toolName = String(params.name || "");
      const tool = this.tools.get(toolName);
      if (!tool) {
        this.#sendResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${toolName}` }) }],
          isError: true
        });
        return;
      }
      try {
        const result = await tool.handler(params.arguments || {});
        const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        this.#sendResult(id, {
          content: [{ type: "text", text }],
          isError: false
        });
      } catch (error) {
        this.#sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error instanceof Error ? error.message : String(error)
              })
            }
          ],
          isError: true
        });
      }
      return;
    }

    if (id !== undefined) {
      this.#sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  #maybeExit() {
    if (this.stdinEnded && this.inFlight === 0) {
      process.exit(0);
    }
  }

  #drainBuffer() {
    for (;;) {
      // Skip leading CR/LF blank lines and horizontal whitespace before frame start
      while (
        this.buffer.length > 0 &&
        (this.buffer[0] === 0x0d || this.buffer[0] === 0x0a || this.buffer[0] === 0x20 || this.buffer[0] === 0x09)
      ) {
        this.buffer = this.buffer.subarray(1);
      }
      if (this.buffer.length === 0) {
        return;
      }

      // Detect HTTP-style header framing explicitly (Content-Length / Content-Type in any order)
      const headPreview = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("utf8");
      if (/^(?:Content-Length|Content-Type)\s*:/i.test(headPreview)) {
        const sepIdx = this.buffer.indexOf("\r\n\r\n");
        const altSepIdx = sepIdx < 0 ? this.buffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx >= 0 ? sepIdx : altSepIdx;
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) {
          return;
        }
        const headerText = this.buffer.subarray(0, headerEnd).toString("utf8");
        const match = headerText.match(/^Content-Length:\s*(\d+)/im);
        if (match) {
          this.useContentLength = true;
          const contentLen = Number(match[1]);
          const bodyStart = headerEnd + sepLen;
          if (this.buffer.length < bodyStart + contentLen) {
            return;
          }
          const bodyText = this.buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
          this.buffer = this.buffer.subarray(bodyStart + contentLen);
          this.#dispatchRaw(bodyText);
          continue;
        }
      }

      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx < 0) {
        return;
      }
      const line = this.buffer.subarray(0, nlIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (line) {
        this.#dispatchRaw(line);
      }
    }
  }

  #dispatchRaw(raw) {
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    this.inFlight += 1;
    this.#handleMessage(frame)
      .catch((error) => {
        process.stderr.write(`[dsh-mcp] handler error: ${error instanceof Error ? error.message : String(error)}\n`);
        if (frame.id !== undefined) {
          this.#sendError(frame.id, -32603, error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.#maybeExit();
      });
  }

  start() {
    process.stdin.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.#drainBuffer();
    });
    process.stdin.on("end", () => {
      this.stdinEnded = true;
      this.#maybeExit();
    });
  }
}
