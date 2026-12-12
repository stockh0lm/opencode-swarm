/**
 * #4164 end to end: a reopen made with update_task_status force repair can
 * only complete again on the old approvals when the operator opted in with
 * `retain_stage_b_verdicts: true`.
 *
 * Path exercised (all real code, no seams): verified task completed →
 * update_task_status force repair (in_progress, idle) → recover_stage_a_task
 * (settlement-backed Stage A; its justification is task-wide, not bound to
 * the reopened generation) → ONE advisory gate (critic_sounding_board) →
 * update_task_status completed.
 *  - Without the flag the completion is refused for missing reviewer and
 *    test_engineer: a reopen for a post-completion defect cannot be closed
 *    again with no new review.
 *  - With the flag the kept receipts complete the required gate set and the
 *    durable workflow reaches tests_run (the administrative catch-22 escape
 *    the opt-in exists for), so the completion is no longer refused for
 *    missing Stage-B gates. The tool's separate v1 review-route receipt
 *    check is not synthesized by this fixture (it is written by real Stage-B
 *    dispatches), so the positive case stops at the gate verdict; the
 *    reducer-level completion is pinned in
 *    tests/unit/workflow/repair-idle-retains-qa-gates-4164.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin/tool';
import {
	readTaskEvidenceRaw,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { executeRecoverStageATask } from '../../../src/tools/recover-stage-a-task';
import { executeUpdateTaskStatus } from '../../../src/tools/update-task-status';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	writeCommittedWal,
	writeGreenBundles,
} from '../workflow/_settlement-recovery-2828-helpers';

const ARCHITECT = 'arch-4164';

let directory = '';
let cleanup = (): void => {};

function writePlan(): void {
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify(
			{
				schema_version: '1.0.0',
				title: 'Retain Stage B verdicts e2e',
				swarm: 'test-swarm',
				current_phase: 1,
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'complete',
						tasks: [
							{
								id: '1.1',
								phase: 1,
								status: 'completed',
								size: 'small',
								description: 'Exact task',
								depends: [],
								files_touched: ['src/changed.ts'],
							},
						],
					},
				],
			},
			null,
			2,
		),
	);
}

/** accepted_mutation → Stage A → reviewer → test_engineer → complete@1. */
async function completeVerifiedTask(): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'pre-check:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_b_completed',
		gate: 'reviewer',
		sessionId: 'ses-reviewer-setup',
		expectedGeneration: 1,
		transitionId: 'reviewer:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_b_completed',
		gate: 'test_engineer',
		sessionId: 'ses-te-setup',
		expectedGeneration: 1,
		transitionId: 'te:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'task_completed',
		expectedGeneration: 1,
		transitionId: 'complete:setup-1.1',
	});
	expect(readTaskEvidenceRaw(directory, '1.1')?.workflow?.state).toBe(
		'complete',
	);
}

/**
 * Reopen with the force repair, recover Stage A through the tool, record one
 * advisory gate, then ask update_task_status to complete the task.
 */
async function reopenAndRecomplete(retain: boolean | 'omit') {
	const ctx = { sessionID: ARCHITECT } as ToolContext;
	const repair = await executeUpdateTaskStatus(
		{
			task_id: '1.1',
			status: 'in_progress',
			force: true,
			expected_state: 'complete',
			expected_generation: 1,
			target_state: 'idle',
			reason:
				retain === true
					? 'administrative reopen of unchanged code'
					: 'Reviewer found a post-completion defect',
			transition_id: 'reopen-1.1-generation-1',
			...(retain === 'omit' ? {} : { retain_stage_b_verdicts: retain }),
		},
		directory,
		ctx,
	);
	expect(repair.success).toBe(true);

	writeCommittedWal(directory, '1.1');
	await writeGreenBundles(directory);
	const recovered = JSON.parse(
		await executeRecoverStageATask(
			{ task_id: '1.1', reason: 'settlement-backed Stage A after reopen' },
			directory,
			{ sessionID: ARCHITECT },
		),
	) as { success: boolean; state?: string; generation?: number };
	expect(recovered).toMatchObject({
		success: true,
		state: 'pre_check_passed',
		generation: 2,
	});

	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'gate_recorded',
		gate: 'critic_sounding_board',
		sessionId: 'ses-sb-fresh',
		expectedGeneration: 2,
		transitionId: 'sb-fresh:1.1',
	});

	return executeUpdateTaskStatus(
		{ task_id: '1.1', status: 'completed' },
		directory,
		ctx,
	);
}

beforeEach(async () => {
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('uts-retain-e2e-4164-'));
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	writePlan();
	ensureAgentSession(ARCHITECT, 'architect', directory);
	await completeVerifiedTask();
});

afterEach(() => {
	resetSwarmState();
	cleanup();
});

describe('force repair → recover_stage_a_task → completion (#4164)', () => {
	for (const retain of ['omit', false] as const) {
		test(`without the opt-in (${String(retain)}), completion is refused for missing reviewer/test_engineer`, async () => {
			const completion = await reopenAndRecomplete(retain);

			expect(completion.success).toBe(false);
			const detail = [completion.message, ...(completion.errors ?? [])].join(
				' ',
			);
			const missing = detail.match(/Missing gates: \[([^\]]*)\]/);
			expect(missing?.[1]).toContain('reviewer');
			expect(missing?.[1]).toContain('test_engineer');
			const evidence = readTaskEvidenceRaw(directory, '1.1');
			expect(evidence?.workflow).toMatchObject({
				state: 'pre_check_passed',
				generation: 2,
			});
			expect(evidence?.gates.reviewer).toBeUndefined();
			expect(evidence?.gates.test_engineer).toBeUndefined();
			const plan = JSON.parse(
				fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
			);
			expect(plan.phases[0].tasks[0].status).toBe('in_progress');
		});
	}

	test('with retain_stage_b_verdicts: true, the kept receipts satisfy the Stage-B gates', async () => {
		const completion = await reopenAndRecomplete(true);

		const evidence = readTaskEvidenceRaw(directory, '1.1');
		expect(evidence?.workflow).toMatchObject({
			state: 'tests_run',
			generation: 2,
		});
		expect(evidence?.gates.reviewer?.sessionId).toBe('ses-reviewer-setup');
		expect(evidence?.gates.test_engineer?.sessionId).toBe('ses-te-setup');
		const detail = [completion.message, ...(completion.errors ?? [])].join(' ');
		expect(detail).not.toContain('Missing gates');
	});
});
