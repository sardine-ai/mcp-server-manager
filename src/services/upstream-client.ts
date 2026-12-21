/**
 * MCP client for upstream servers that survives tools with unusable output schemas.
 *
 * The SDK's `Client.listTools()` compiles every tool's `outputSchema` and throws if one of them
 * cannot be compiled (for example a `$ref` to a `$defs` entry the schema does not contain). One
 * such tool would make the whole server unusable: the gateway skips it and `mcpsm test` fails.
 * Clients created here keep the server: the tool stays listed without its `outputSchema`, so
 * its results are passed through unvalidated (with or without `structuredContent`) and downstream
 * clients do not hit the same error.
 * Tools with valid output schemas are validated as before.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolResultSchema,
  type CallToolRequest,
  type CompatibilityCallToolResultSchema,
  type ListToolsRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation/types.js";
import { createLogger } from "../shared/logger.js";

const logger = createLogger("upstream-client");

/** Compiles schemas like the SDK default, but remembers the ones that fail instead of throwing */
class TolerantSchemaValidator implements jsonSchemaValidator {
  private readonly ajv = new AjvJsonSchemaValidator();
  readonly unusable = new WeakMap<object, string>();

  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    try {
      return this.ajv.getValidator<T>(schema);
    } catch (error) {
      this.unusable.set(schema, error instanceof Error ? error.message : String(error));
      return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
    }
  }
}

/**
 * The SDK caches a validator for every tool that declares an output schema, and `callTool()`
 * then rejects any successful result without `structuredContent`. For a tool whose schema could
 * not be compiled that check outlives the schema, so this client skips it for those tools.
 */
class UpstreamClient extends Client {
  /** Tools whose output schema could not be compiled, as of the last `listTools()`, with the reason */
  readonly unusableOutputSchemas = new Map<string, string>();
  private readonly schemas: TolerantSchemaValidator;
  private readonly taskRequired = new Set<string>();

  constructor(info: { name: string; version: string }, schemas = new TolerantSchemaValidator()) {
    super(info, { capabilities: {}, jsonSchemaValidator: schemas });
    this.schemas = schemas;
  }

  override async listTools(params?: ListToolsRequest["params"], options?: RequestOptions) {
    const result = await super.listTools(params, options);
    this.unusableOutputSchemas.clear();
    this.taskRequired.clear();
    for (const tool of result.tools) {
      const reason = tool.outputSchema && this.schemas.unusable.get(tool.outputSchema);
      if (reason) this.unusableOutputSchemas.set(tool.name, reason);
      if (tool.execution?.taskSupport === "required") this.taskRequired.add(tool.name);
    }
    return result;
  }

  override async callTool(
    params: CallToolRequest["params"],
    resultSchema:
      typeof CallToolResultSchema | typeof CompatibilityCallToolResultSchema = CallToolResultSchema,
    options?: RequestOptions
  ) {
    // Tools that require tasks keep the SDK's guard, which runs before any schema check
    if (!this.unusableOutputSchemas.has(params.name) || this.taskRequired.has(params.name)) {
      return super.callTool(params, resultSchema, options);
    }
    // The same request as `super.callTool()`, without the output checks of the dropped schema
    return this.request({ method: "tools/call", params }, resultSchema, options);
  }
}

export function createUpstreamClient(info: { name: string; version: string }): Client {
  return new UpstreamClient(info);
}

/**
 * `client.listTools()`, minus the output schemas that could not be compiled. Use it for clients
 * from `createUpstreamClient`; others are listed unchanged.
 */
export async function listUpstreamTools(
  client: Client,
  serverName: string,
  options?: RequestOptions
): Promise<Tool[]> {
  const { tools = [] } = await client.listTools(undefined, options);
  if (!(client instanceof UpstreamClient)) return tools;

  return tools.map((tool) => {
    const reason = client.unusableOutputSchemas.get(tool.name);
    if (!reason) return tool;
    logger.warn(
      `${serverName}: ignoring the output schema of tool "${tool.name}" (${reason}); its results will not be validated`
    );
    const { outputSchema: _outputSchema, ...rest } = tool;
    return rest;
  });
}
