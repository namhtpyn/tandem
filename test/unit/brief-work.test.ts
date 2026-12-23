// WORKFLOW INTEGRITY: the brief speaks as its reader, carries child outcomes,
// marks the assignee's outputs as review evidence, and the result-less work
// re-dispatch rides a CORRECTION block.
import { describe, expect, it } from 'vitest';

import { buildBrief, WORK_CORRECTION_MARKER } from '#server/domains/tasks/brief.service';
import { ACTIVITY_KIND } from '#shared/enums';

const P = (id: string, name: string, title: string | null = null) => ({ id, name, title, kind: 'human' });
const base = {
  agent: P('00000000-0000-7000-8000-cba5723598ca', 'Zed', 'CEO'),
  agentInstructions: '',
  upChain: [],
  directReports: [],
  extraChains: [],
  task: {
    title: 'Ship it',
    description: 'Do the thing',
    ownerName: 'Nam',
    reviewerNames: [],
    projectName: null,
  },
  outDir: '~/.tandem/t-123/attachments/out/',
  recentActivity: [{ kind: ACTIVITY_KIND.NOTE, authorName: 'Nam', body: 'go' }],
};

describe('brief — workflow integrity', () => {
  it('a work brief lists each subtask outcome so the parent never guesses', () => {
    const b = buildBrief({
      ...base,
      children: [
        { title: 'Build endpoint', status: 'Done', assigneeName: 'Jay', result: 'GET /v2/users is live' },
        { title: 'Launch post', status: 'Cancelled', assigneeName: 'Red', result: 'client dropped it' },
      ],
    });
    expect(b).toContain('SUBTASKS (what each produced or why it stopped):');
    expect(b).toContain('- Build endpoint — Done (Jay): GET /v2/users is live');
    expect(b).toContain('- Launch post — Cancelled (Red): client dropped it');
  });
  it('a subtask without a recorded result says so instead of rendering blank', () => {
    const b = buildBrief({ ...base, children: [{ title: 'Kid', status: 'Done', assigneeName: null, result: null }] });
    expect(b).toContain('- Kid — Done: (no result recorded)');
  });
  it('child outcomes ride the relay branch too (the parent second turn)', () => {
    const b = buildBrief({
      ...base,
      relay: true,
      children: [{ title: 'Kid', status: 'Done', assigneeName: 'Jay', result: 'ok' }],
    });
    expect(b).toContain('SUBTASKS');
    expect(b).not.toContain('\nTASK\n'); // still a relay, not a re-brief
  });
  it('review evidence outputs are marked as submitted by the assignee', () => {
    const b = buildBrief({
      ...base,
      attachments: [
        {
          id: 'a1',
          filename: 'shot.png',
          mime: 'image/png',
          size: 2048,
          remotePath: '~/.tandem/t-1/attachments/shot.png',
          inline: false,
          evidence: true,
        },
      ],
    });
    expect(b).toContain('submitted by the assignee');
    const input = buildBrief({
      ...base,
      attachments: [
        {
          id: 'a2',
          filename: 'brief.pdf',
          mime: 'application/pdf',
          size: 2048,
          remotePath: '~/.tandem/t-1/attachments/brief.pdf',
          inline: false,
        },
      ],
    });
    expect(input).not.toContain('submitted by the assignee');
  });
  it('the result-less work re-dispatch carries the CORRECTION block; a normal brief does not', () => {
    const corrected = buildBrief({ ...base, relay: true, workCorrection: true });
    expect(corrected).toContain(WORK_CORRECTION_MARKER);
    expect(corrected).toContain('WITHOUT a valid result envelope');
    const plain = buildBrief({ ...base, relay: true });
    expect(plain).not.toContain(WORK_CORRECTION_MARKER);
  });
});
