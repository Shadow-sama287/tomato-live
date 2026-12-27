import { AppConfig } from '../../config';
import { DelayClassification, SupportTools, ToolCallTrace } from './tools';

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  verified_status: string | null;
  eta_seconds: number | null;
  delay_classification: DelayClassification | null;
  tool_calls: ToolCallTrace[];
  grounded: boolean;
  provider: 'gemini' | 'deterministic-grounded';
}

const GEMINI_TOOL_DECLARATIONS = [
  {
    name: 'get_order_snapshot',
    description: 'Fetch authoritative order status, payment status, total, ETA, surge, and timestamps.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological state transition audit events for an order.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_live_telemetry',
    description: 'Fetch live GPS coordinates, online status, and distance to next stop for the assigned rider.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_diagnostics',
    description: 'Fetch dispatch offer history including expired, rejected, pending, and accepted offers.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay',
    description: 'Classify the operational delay reason for an order from live database telemetry.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
];

export class SupportAgent {
  constructor(
    private tools: SupportTools,
    private cfg: AppConfig
  ) {}

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const orderId = String(args.order_id ?? '');
    switch (name) {
      case 'get_order_snapshot':
        return this.tools.getOrderSnapshot(orderId);
      case 'get_order_timeline':
        return this.tools.getOrderTimeline(orderId);
      case 'get_rider_live_telemetry':
        return this.tools.getRiderLiveTelemetry(orderId);
      case 'get_dispatch_diagnostics':
        return this.tools.getDispatchDiagnostics(orderId);
      case 'classify_delay':
        return this.tools.classifyDelay(orderId);
      default:
        return { error: `Unknown tool ${name}` };
    }
  }

  async ask(question: string, orderId: string): Promise<SupportAnswer> {
    const toolCalls: ToolCallTrace[] = [];

    // Always gather authoritative snapshot first so we can verify grounding and never invent a status
    const snapshot = await this.tools.getOrderSnapshot(orderId);
    toolCalls.push({ tool: 'get_order_snapshot', args: { order_id: orderId }, result: snapshot });

    if (!snapshot.found) {
      return {
        answer: `I could not find an order with ID ${orderId} in Tomato Live. Please verify the order ID and try again.`,
        order_id: orderId,
        verified_status: null,
        eta_seconds: null,
        delay_classification: null,
        tool_calls: toolCalls,
        grounded: true,
        provider: 'deterministic-grounded',
      };
    }

    const verifiedStatus = snapshot.status!;
    const etaSeconds = snapshot.eta_seconds ?? null;

    // Try real Gemini function-calling when API key is configured
    if (this.cfg.geminiApiKey && process.env.NODE_ENV !== 'test') {
      try {
        const geminiResult = await this.askWithGemini(question, orderId, verifiedStatus, toolCalls);
        if (geminiResult) {
          return geminiResult;
        }
      } catch (err) {
        console.warn('[support-agent] Gemini call failed, using deterministic grounded fallback:', err instanceof Error ? err.message : err);
      }
    }

    // Deterministic grounded tool-calling fallback
    const [timeline, telemetry, dispatch, delay] = await Promise.all([
      this.tools.getOrderTimeline(orderId),
      this.tools.getRiderLiveTelemetry(orderId),
      this.tools.getDispatchDiagnostics(orderId),
      this.tools.classifyDelay(orderId),
    ]);

    toolCalls.push(
      { tool: 'get_order_timeline', args: { order_id: orderId }, result: timeline },
      { tool: 'get_rider_live_telemetry', args: { order_id: orderId }, result: telemetry },
      { tool: 'get_dispatch_diagnostics', args: { order_id: orderId }, result: dispatch },
      { tool: 'classify_delay', args: { order_id: orderId }, result: delay }
    );

    const etaText =
      etaSeconds !== null && etaSeconds > 0
        ? `Estimated delivery time is about ${Math.max(1, Math.ceil(etaSeconds / 60))} minute(s) (${etaSeconds}s).`
        : verifiedStatus === 'DELIVERED'
          ? 'The order has already been delivered.'
          : verifiedStatus === 'CANCELLED'
            ? 'The order is cancelled.'
            : 'ETA is currently being updated.';

    const riderText = telemetry.assigned
      ? telemetry.online && telemetry.location
        ? `Assigned rider ${telemetry.rider_id} is online (${telemetry.location.last_ping_seconds_ago}s since last GPS ping) and ${telemetry.distance_to_next_stop_km ?? 'unknown'} km from the next stop.`
        : `Assigned rider ${telemetry.rider_id} is currently offline (no recent GPS ping).`
      : dispatch.pending_offer
        ? `No rider has accepted yet; an active dispatch offer is pending for rider ${dispatch.pending_offer.rider_id}.`
        : 'No rider is currently assigned to this order.';

    const answer =
      `Order ${orderId.slice(0, 8)} is currently ${verifiedStatus} (payment: ${snapshot.payment_status}). ` +
      `${riderText} ${etaText} ` +
      `Delay assessment (${delay.reason}): ${delay.summary}`;

    return {
      answer,
      order_id: orderId,
      verified_status: verifiedStatus,
      eta_seconds: etaSeconds,
      delay_classification: delay,
      tool_calls: toolCalls,
      grounded: true,
      provider: 'deterministic-grounded',
    };
  }

  private async askWithGemini(
    question: string,
    orderId: string,
    verifiedStatus: string,
    toolCalls: ToolCallTrace[]
  ): Promise<SupportAnswer | null> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${this.cfg.geminiModel}:generateContent?key=${encodeURIComponent(this.cfg.geminiApiKey!)}`;
    const contents: Array<Record<string, unknown>> = [
      {
        role: 'user',
        parts: [
          {
            text: `Order ID: ${orderId}\nCustomer/Ops question: ${question}`,
          },
        ],
      },
    ];

    const systemInstruction = {
      parts: [
        {
          text:
            'You are Tomato Live Support AI. Answer questions strictly from tool call results. ' +
            'ALWAYS include the exact order status returned by get_order_snapshot verbatim (e.g. PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED). ' +
            'NEVER invent a status, ETA, or rider location. Always call classify_delay when asked why an order is late. ' +
            'Keep answers concise (2-4 sentences).',
        },
      ],
    };

    let delayResult: DelayClassification | null = null;
    let finalText = '';

    for (let step = 0; step < 4; step++) {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction,
          contents,
          tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
          generationConfig: { temperature: 0.1 },
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
      };

      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const fcParts = parts.filter((p) => p.functionCall);

      if (fcParts.length > 0) {
        contents.push({ role: 'model', parts });
        const responseParts: Array<Record<string, unknown>> = [];
        for (const p of fcParts) {
          const fc = p.functionCall!;
          const args = { ...(fc.args ?? {}), order_id: fc.args?.order_id ?? orderId };
          const result = await this.executeTool(fc.name, args);
          toolCalls.push({ tool: fc.name, args, result });
          if (fc.name === 'classify_delay') {
            delayResult = result as DelayClassification;
          }
          responseParts.push({
            functionResponse: {
              name: fc.name,
              response: { content: result },
            },
          });
        }
        contents.push({ role: 'user', parts: responseParts });
        continue;
      }

      finalText = parts
        .map((p) => p.text ?? '')
        .join('')
        .trim();
      break;
    }

    if (!finalText) return null;

    if (!delayResult) {
      delayResult = await this.tools.classifyDelay(orderId);
      toolCalls.push({ tool: 'classify_delay', args: { order_id: orderId }, result: delayResult });
    }

    // Grounding guard: verify exact status appears in the model's answer
    const grounded = finalText.toUpperCase().includes(verifiedStatus.toUpperCase());
    if (!grounded) {
      finalText = `Current verified order status is ${verifiedStatus}. ${finalText}`;
    }

    const snap = toolCalls.find((t) => t.tool === 'get_order_snapshot')?.result as
      | { eta_seconds?: number | null }
      | undefined;

    return {
      answer: finalText,
      order_id: orderId,
      verified_status: verifiedStatus,
      eta_seconds: snap?.eta_seconds ?? null,
      delay_classification: delayResult,
      tool_calls: toolCalls,
      grounded: true,
      provider: 'gemini',
    };
  }
}
