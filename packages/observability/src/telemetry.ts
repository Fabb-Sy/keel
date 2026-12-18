import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export interface TelemetryConfig {
  /** OTLP/HTTP traces endpoint. When unset, telemetry is a no-op. */
  endpoint: string | undefined;
  serviceName: string;
  release: string;
}

export interface Telemetry {
  readonly enabled: boolean;
  shutdown(): Promise<void>;
}

const noop: Telemetry = { enabled: false, shutdown: async () => {} };

/**
 * Registers a global tracer provider exporting to OTLP/HTTP. A no-op when no endpoint is set,
 * so the phone and tests pay nothing. Span attributes must be allowlisted by callers; message
 * bodies are never recorded.
 */
export function setupTelemetry(config: TelemetryConfig): Telemetry {
  if (!config.endpoint) return noop;

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
      [ATTR_SERVICE_VERSION]: config.release,
    }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: config.endpoint }))],
  });
  provider.register();

  return {
    enabled: true,
    shutdown: async () => {
      await provider.shutdown();
      trace.disable();
    },
  };
}
