export {
  type Config,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_KB_MIN_SCORE,
  DEFAULT_LLM_FALLBACK_MODEL,
  DEFAULT_LLM_FALLBACK_PROVIDER,
  DEFAULT_LLM_LOCAL_MODEL,
  DEFAULT_LLM_MODEL,
  envSchema,
  ROLES,
  type Role,
} from "./env.js";
export { ConfigError, type EnvSource, loadConfig, parseConfig } from "./load.js";
