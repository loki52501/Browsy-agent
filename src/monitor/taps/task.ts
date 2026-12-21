// The agent's own taps, put on the deps an agent runs with: each supervisor warning it emits becomes an
// `anomaly` span (a warning is a span, not an event), and each wait on the person's answer is a `wait`
// span. The loop opens its task, turn and tool spans itself, through deps.telemetry.
import type { EventBody, Inbox, RunTaskDeps } from '../../contracts.ts';
import { NOOP_TELEMETRY, type Telemetry } from '../Telemetry.ts';
import { siteOf } from '../model.ts';

export function traceTaskDeps(deps: RunTaskDeps, telemetry: Telemetry): RunTaskDeps {
  if (telemetry === NOOP_TELEMETRY) return deps;
  return { ...deps, telemetry, emit: traceEmit(deps.emit, telemetry), inbox: traceInbox(deps.inbox, telemetry) };
}

function traceEmit(emit: (body: EventBody) => void, telemetry: Telemetry): (body: EventBody) => void {
  return (body) => {
    if (body.type === 'anomaly') {
      const at = Date.now();
      const { anomaly, remedy } = body;
      telemetry.record({
        kind: 'anomaly',
        name: anomaly.type,
        startedAt: at,
        endedAt: at,
        site: siteOf(typeof anomaly.evidence.url === 'string' ? anomaly.evidence.url : null),
        attrs: { severity: anomaly.severity, remedy: remedy.kind, step: body.step, evidence: anomaly.evidence },
      });
    }
    emit(body);
  };
}

function traceInbox(inbox: Inbox, telemetry: Telemetry): Inbox {
  return {
    drain() {
      const messages = inbox.drain();
      if (messages.length > 0) telemetry.event('messages_in', { count: messages.length });
      return messages;
    },
    next(signal) {
      return telemetry.span({ kind: 'wait', name: 'ask_user' }, async (span) => {
        const answer = await inbox.next(signal);
        span.set({ answerChars: answer.length });
        return answer;
      });
    },
  };
}
