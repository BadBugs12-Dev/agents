/* eslint-disable */
// Environment bindings for the authenticated Claude MCP bridge.
interface __BaseEnv_Env {
  OAUTH_KV: KVNamespace;
  MCP_RESOURCE: string;
  ANTHROPIC_API_KEY: string;
  BRIDGE_PASSWORD: string;
  ANTHROPIC_MODEL?: string;
}
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./src/server");
  }
  interface Env extends __BaseEnv_Env {}
}
interface Env extends __BaseEnv_Env {}
type StringifyValues<EnvType extends Record<string, unknown>> = {
  [Binding in keyof EnvType]: EnvType[Binding] extends string
    ? string
    : EnvType[Binding];
};
declare namespace NodeJS {
  interface ProcessEnv extends StringifyValues<
    Pick<Cloudflare.Env, "MCP_RESOURCE">
  > {}
}
