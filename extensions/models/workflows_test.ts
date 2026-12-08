/** The headless path: @swamp/agent-runner runs the turn, then session-agent records it (even after a failure). */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { parse } from "jsr:@std/yaml@1";

type Step = { name: string; task: { type: string; modelIdOrName: string; methodName: string; inputs: Record<string, unknown> } };
type Job = { name: string; steps: Step[]; dependsOn?: { job: string; condition: { type: string } }[] };
type Wf = { id: string; name: string; inputs: { properties: Record<string, unknown>; required?: string[] }; jobs: Job[] };

const load = async (f: string) => parse(await Deno.readTextFile(new URL(`../workflows/${f}`, import.meta.url))) as Wf;
const ALLOWED = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent", "WebSearch", "WebFetch"];

for (const [file, name, resume] of [["session_agent_start.yaml", "@vcjdeboer/session-agent/start", false], ["session_agent_ask.yaml", "@vcjdeboer/session-agent/ask", true]] as const) {
  Deno.test(`${file}: agent-runner run, then record with the run result`, async () => {
    const wf = await load(file);
    assertEquals(wf.name, name);
    assert(/^[0-9a-f-]{36}$/.test(wf.id));
    const agent = wf.jobs.find((j) => j.name === "agent")!.steps[0];
    assertEquals([agent.name, agent.task.type, agent.task.methodName], ["run", "model_method", "run"]);
    assertEquals(agent.task.inputs.readOnly, false);
    assertEquals((agent.task.inputs.providerConfig as { claude: { allowedTools: string[] } }).claude.allowedTools, ALLOWED);
    assertEquals("resumeSessionId" in agent.task.inputs, resume);
    const rec = wf.jobs.find((j) => j.name === "record")!;
    assertEquals(rec.steps[0].task.methodName, "record");
    // the run result goes to the recorder; a run that wrote none passes an empty object, so the turn is still recorded
    assertEquals(rec.steps[0].task.inputs, { run: "${{ has(steps.run.outputs) ? steps.run.outputs : {} }}" });
    assertEquals(rec.dependsOn, [{ job: "agent", condition: { type: "completed" } }], "record runs even when the turn fails");
    // after recording, the workflow fails when the agent did: agent-runner returns normally with a nonzero exitCode
    const check = rec.steps[1] as unknown as { name: string; task: { type: string; expr: string }; dependsOn: unknown };
    assertEquals([check.name, check.task.type], ["agent-succeeded", "assert"]);
    assertEquals(check.dependsOn, [{ step: "record", condition: { type: "completed" } }], "checked after recording");
    assertEquals(
      check.task.expr.trim(),
      "has(steps.run.outputs) && steps.run.outputs.exitCode == 0 && !(has(steps.run.outputs.capacityStop) && steps.run.outputs.capacityStop)",
    );
    for (const k of ["runner", "recorder", "prompt", "projectDir"]) assert(wf.inputs.required?.includes(k), k);
  });
}
