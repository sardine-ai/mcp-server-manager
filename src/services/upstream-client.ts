/**
 * MCP client for upstream servers that survives tools with unusable output schemas.
 *
 * The SDK's `Client.listTools()` compiles every tool's `outputSchema` and throws if one of them
 * cannot be compiled (for example a `$ref` to a `$defs` entry the schema does not contain). One
 * such tool would make the whole server unusable: the gateway skips it and `mcpsm test` fails.
 * Clients created here keep the server: the tool stays listed without its `outputSchema`, so
 * its results are passed through unvalidated and downstream clients do not hit the same error.
 * Tools with valid output schemas are validated as before.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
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

const validators = new WeakMap<Client, TolerantSchemaValidator>();

export function createUpstreamClient(info: { name: string; version: string }): Client {
  const validator = new TolerantSchemaValidator();
  const client = new Client(info, { capabilities: {}, jsonSchemaValidator: validator });
  validators.set(client, validator);
  return client;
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
  const validator = validators.get(client);
  if (!validator) return tools;

  return tools.map((tool) => {
    const reason = tool.outputSchema && validator.unusable.get(tool.outputSchema);
    if (!reason) return tool;
    logger.warn(
      `${serverName}: ignoring the output schema of tool "${tool.name}" (${reason}); its results will not be validated`
    );
    const { outputSchema: _outputSchema, ...rest } = tool;
    return rest;
  });
}
