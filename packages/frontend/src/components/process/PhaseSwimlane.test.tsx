// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import PhaseSwimlane from './PhaseSwimlane';
import { edgeLabelText } from './swimlaneText';
import type { PhaseSwimlaneModel } from '@ronl/shared';

const MODEL: PhaseSwimlaneModel = {
  phaseCode: 'R2.2',
  lanes: [
    { key: 'l1', label: 'Projectleider' },
    { key: 'l2', label: 'Ontwerper' },
  ],
  nodes: [
    { id: 's', bpmnId: 's', kind: 'start', col: 0, row: 0, label: 'Start' },
    { id: 't', bpmnId: 't', kind: 'task', col: 1, row: 1, label: 'Opstellen VO' },
    { id: 'p', bpmnId: 'p', kind: 'parallel', col: 2, row: 1, label: 'Split' },
    { id: 'e1', bpmnId: 'e1', kind: 'end', col: 3, row: 0, label: 'Klaar A' },
    { id: 'e2', bpmnId: 'e2', kind: 'end', col: 3, row: 1, label: 'Klaar B' },
  ],
  edges: [
    { from: 's', to: 't' },
    { from: 't', to: 'p', label: 'Ja' },
    { from: 'p', to: 'e1' },
    { from: 'p', to: 'e2' },
  ],
};

const EMPTY_MODEL: PhaseSwimlaneModel = {
  phaseCode: 'R0.0',
  lanes: [],
  nodes: [],
  edges: [],
};

// Back-edge `d` shape is `M ax ay V <bandY> H bx V by` — the y-value of the
// horizontal segment is the number between the first "V" and "H".
function bandYOf(path: Element): number {
  const d = path.getAttribute('d') ?? '';
  const m = d.match(/V\s+(-?[\d.]+)\s+H/);
  expect(m).not.toBeNull();
  return Number(m![1]);
}

// Exercises shapes and edge routings the two models above never touch: an
// exclusive (non-parallel) gateway, a service task, a doc-carrying task, a
// same-column edge, a rework (back) edge, and a dangling edge (no matching node).
const RICH_MODEL: PhaseSwimlaneModel = {
  phaseCode: 'R6.1',
  lanes: [{ key: 'l1', label: 'Lane A' }],
  nodes: [
    { id: 'g1', bpmnId: 'g1', kind: 'gateway', col: 0, row: 0, label: 'Gateway_Raw' },
    { id: 'g2', bpmnId: 'g2', kind: 'gateway', col: 1, row: 0, label: 'Gateway_Two' },
    { id: 'colA', bpmnId: 'colA', kind: 'task', col: 2, row: 0, label: 'Col A' },
    { id: 'colB', bpmnId: 'colB', kind: 'task', col: 2, row: 1, label: 'Col B' },
    { id: 'svc', bpmnId: 'svc', kind: 'service', col: 3, row: 0, label: 'Service Task' },
    {
      id: 'docTask',
      bpmnId: 'docTask',
      kind: 'task',
      col: 3,
      row: 1,
      label: 'Doc Task',
      docs: ['Doc X', 'Doc Y'],
    },
    { id: 'claimed', bpmnId: 'claimed', kind: 'task', col: 4, row: 0, label: 'Claimed Task' },
  ],
  edges: [
    { from: 'g1', to: 'g2' },
    { from: 'colA', to: 'colB' },
    { from: 'docTask', to: 'g1', back: true },
    { from: 'ghost', to: 'g1' },
  ],
};

describe('PhaseSwimlane', () => {
  it('renders a lane label row per lane', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    expect(container.querySelectorAll('.pb-swim-lane-label')).toHaveLength(2);
  });

  it('renders every node', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const drawn = container.querySelectorAll(
      '.pb-swim-node, .pb-swim-event, .pb-swim-gate, .pb-swim-bar, .pb-swim-merge'
    );
    expect(drawn).toHaveLength(5);
  });

  it('renders both end events', () => {
    // R2.1 has one end event, so the old renderer never met a second.
    // R5.3 has four.
    const { getByText } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    expect(getByText('Klaar A')).toBeInTheDocument();
    expect(getByText('Klaar B')).toBeInTheDocument();
  });

  it('draws a parallel split as a bar captioned "tegelijk"', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const bar = container.querySelector('.pb-swim-bar[data-gateway="split"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toBe('tegelijk');
  });

  it('applies status by node id', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{ t: 'done' }} />);
    expect(container.querySelector('.pb-swim-node.done')).not.toBeNull();
  });

  it('renders an empty model without crashing or producing NaN/-Infinity SVG attributes', () => {
    const { container } = render(<PhaseSwimlane model={EMPTY_MODEL} statusById={{}} />);
    expect(container.querySelectorAll('.pb-swim-lane-label')).toHaveLength(0);
    expect(container.querySelectorAll('.pb-swim-node, .pb-swim-event, .pb-swim-gate')).toHaveLength(
      0
    );
    const svg = container.querySelector('svg.pb-swim-svg');
    expect(svg).not.toBeNull();
    const width = svg?.getAttribute('width') ?? '';
    const height = svg?.getAttribute('height') ?? '';
    expect(width).not.toBe('NaN');
    expect(width).not.toContain('Infinity');
    expect(height).not.toBe('NaN');
    expect(height).not.toContain('Infinity');
    expect(Number.isFinite(Number(width))).toBe(true);
    expect(Number.isFinite(Number(height))).toBe(true);
  });

  it('produces no NaN/-Infinity numeric SVG attributes for a populated model', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const svg = container.querySelector('svg.pb-swim-svg')!;
    for (const el of Array.from(svg.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name === 'd' || attr.name === 'id') continue;
        expect(attr.value).not.toContain('NaN');
        expect(attr.value).not.toContain('Infinity');
      }
    }
    expect(svg.getAttribute('width')).not.toContain('NaN');
    expect(svg.getAttribute('height')).not.toContain('NaN');
  });

  it('draws exclusive gateways without two outgoing edges as merge dots, without a label', () => {
    const { container } = render(<PhaseSwimlane model={RICH_MODEL} statusById={{}} />);
    for (const id of ['g1', 'g2']) {
      const g = container.querySelector(`[data-node-id="${id}"]`)!;
      expect(g.classList).toContain('pb-swim-merge');
      expect(g.textContent).toBe('');
    }
    expect(container.textContent).not.toContain('×');
  });

  it('drops a dangling edge (no matching node) instead of drawing a broken path', () => {
    const { container } = render(<PhaseSwimlane model={RICH_MODEL} statusById={{}} />);
    // 4 edges declared, 1 dangling (from: 'ghost') → 3 edge paths drawn
    // (the arrowhead marker's own <path> in <defs> is excluded via `>`).
    expect(container.querySelectorAll('svg.pb-swim-svg > path')).toHaveLength(3);
  });

  it('routes a same-column edge and a rework (back) edge without NaN coordinates', () => {
    const { container } = render(<PhaseSwimlane model={RICH_MODEL} statusById={{}} />);
    const paths = container.querySelectorAll('svg.pb-swim-svg > path');
    for (const p of Array.from(paths)) {
      const d = p.getAttribute('d') ?? '';
      expect(d).not.toContain('NaN');
      expect(d).not.toContain('Infinity');
    }
  });

  it('shows every resolved document label a task carries', () => {
    // A task can produce more than one deliverable, so each gets its own
    // badge rather than the first one standing in for the rest.
    const { getByText } = render(<PhaseSwimlane model={RICH_MODEL} statusById={{}} />);
    expect(getByText('Doc X')).toBeInTheDocument();
    expect(getByText('Doc Y')).toBeInTheDocument();
  });

  it('marks a service task as automatic', () => {
    const { getByText } = render(<PhaseSwimlane model={RICH_MODEL} statusById={{}} />);
    expect(getByText('automatisch')).toBeInTheDocument();
  });

  it('marks the own node of the viewer with the claimed class and an in-progress tab', () => {
    const { container, getByTitle } = render(
      <PhaseSwimlane model={RICH_MODEL} statusById={{}} marks={new Map([['claimed', 'mine']])} />
    );
    expect(container.querySelector('.pb-swim-node-claimed')).not.toBeNull();
    expect(getByTitle('In behandeling')).toBeInTheDocument();
  });

  it('offsets each back-edge band so overlapping-column back edges get distinct y-values', () => {
    // R2.1's two back edges sit in disjoint column ranges ([5,7] and [13,16]),
    // so a single shared band never collided there. A phase with two rework
    // loops whose column ranges OVERLAP (e.g. R3.1's three, R5.2's four) needs
    // each back edge's horizontal segment drawn at its own y, or the lines
    // become visually coincident — not just crowded, indistinguishable.
    const model: PhaseSwimlaneModel = {
      phaseCode: 'R3.1',
      lanes: [
        { key: 'l1', label: 'Lane A' },
        { key: 'l2', label: 'Lane B' },
      ],
      nodes: [
        { id: 'a0', bpmnId: 'a0', kind: 'task', col: 0, row: 0, label: 'A0' },
        { id: 'a1', bpmnId: 'a1', kind: 'task', col: 1, row: 0, label: 'A1' },
        { id: 'a3', bpmnId: 'a3', kind: 'gateway', col: 3, row: 0, label: 'G3' },
        { id: 'a4', bpmnId: 'a4', kind: 'gateway', col: 4, row: 1, label: 'G4' },
      ],
      edges: [
        { from: 'a4', to: 'a1', back: true }, // column range [1,4]
        { from: 'a3', to: 'a0', back: true }, // column range [0,3] — overlaps [1,4]
      ],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} />);
    const paths = Array.from(container.querySelectorAll('svg.pb-swim-svg > path'));
    expect(paths).toHaveLength(2);
    const bandYs = paths.map(bandYOf);
    expect(bandYs[0]).not.toEqual(bandYs[1]);
  });

  it('gives four overlapping-column back edges (R5.2 count) distinct bands, all clear of the last node row', () => {
    // Chain of overlapping column ranges: [1,5], [2,6], [3,7], [4,8].
    const model: PhaseSwimlaneModel = {
      phaseCode: 'R5.2',
      lanes: [
        { key: 'l1', label: 'Lane A' },
        { key: 'l2', label: 'Lane B' },
        { key: 'l3', label: 'Lane C' },
      ],
      nodes: [
        { id: 't1', bpmnId: 't1', kind: 'task', col: 1, row: 0, label: 'T1' },
        { id: 'g1', bpmnId: 'g1', kind: 'gateway', col: 5, row: 0, label: 'G1' },
        { id: 't2', bpmnId: 't2', kind: 'task', col: 2, row: 1, label: 'T2' },
        { id: 'g2', bpmnId: 'g2', kind: 'gateway', col: 6, row: 1, label: 'G2' },
        // Last lane (row 2) carries nodes too — this is the row a squeezed
        // band would have crossed through before the reserve existed.
        { id: 't3', bpmnId: 't3', kind: 'task', col: 3, row: 2, label: 'T3' },
        { id: 'g3', bpmnId: 'g3', kind: 'gateway', col: 7, row: 2, label: 'G3' },
        { id: 't4', bpmnId: 't4', kind: 'task', col: 4, row: 2, label: 'T4' },
        { id: 'g4', bpmnId: 'g4', kind: 'gateway', col: 8, row: 2, label: 'G4' },
      ],
      edges: [
        { from: 'g1', to: 't1', back: true },
        { from: 'g2', to: 't2', back: true },
        { from: 'g3', to: 't3', back: true },
        { from: 'g4', to: 't4', back: true },
      ],
    };
    const { container, getByText } = render(<PhaseSwimlane model={model} statusById={{}} />);
    const paths = Array.from(container.querySelectorAll('svg.pb-swim-svg > path'));
    expect(paths).toHaveLength(4);
    const bandYs = paths.map(bandYOf);

    // 1. All four bands are at distinct y-values.
    expect(new Set(bandYs).size).toBe(4);

    // 2. Every band sits below the last row's node — read the actual
    //    rendered bottom edge off a last-row task (`T3`) rather than
    //    recomputing it from the component's own constants, so this is a
    //    rendered-output assertion, not an implementation-detail one.
    const lastRowNode = getByText('T3').closest('.pb-swim-node') as HTMLElement;
    const lastRowNodeBottom =
      parseFloat(lastRowNode.style.top) + parseFloat(lastRowNode.style.height);
    for (const y of bandYs) {
      expect(y).toBeGreaterThan(lastRowNodeBottom);
    }
  });

  it('reserves no extra canvas height when a model has no back edges', () => {
    // MODEL has zero `back: true` edges — H must equal the pre-reserve
    // lane-only formula exactly: no rework loops, no visual change.
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const svg = container.querySelector('svg.pb-swim-svg')!;
    expect(svg.getAttribute('height')).toBe(String(MODEL.lanes.length * 132));
  });

  it('leaves each lane band and label at exactly ROW_H under the reserve — reserve is empty canvas, nothing stretches', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'R3.1',
      lanes: [
        { key: 'l1', label: 'Lane A' },
        { key: 'l2', label: 'Lane B' },
      ],
      nodes: [
        { id: 'g1', bpmnId: 'g1', kind: 'gateway', col: 3, row: 0, label: 'G1' },
        { id: 't1', bpmnId: 't1', kind: 'task', col: 0, row: 0, label: 'T1' },
      ],
      edges: [{ from: 'g1', to: 't1', back: true }],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} />);
    const svg = container.querySelector('svg.pb-swim-svg')!;
    const bands = Array.from(container.querySelectorAll('.pb-swim-band')) as HTMLElement[];
    const labels = Array.from(container.querySelectorAll('.pb-swim-lane-label')) as HTMLElement[];

    // Lane B has no nodes, so it is slim (44). 1 back edge → reserve = 1*14+10 = 24;
    // H = 132 + 44 + 24 = 200.
    expect(svg.getAttribute('height')).toBe('200');
    // Every band and label keeps its lane height — the reserve below them is
    // not band/label coverage, so it must be blank canvas.
    expect(bands.map((b) => b.style.height)).toEqual(['132px', '44px']);
    expect(labels.map((l) => l.style.height)).toEqual(['132px', '44px']);
    const bandCoverage = bands.reduce((sum, b) => sum + parseFloat(b.style.height), 0);
    expect(bandCoverage).toBe(176); // strictly less than H (200)
  });

  describe('collision stacking (nodes sharing a row/col cell)', () => {
    // Two multi-node cells — 3 nodes share (row 0, col 1) and 2 nodes share
    // (row 1, col 0) — plus single-occupant cells elsewhere, so lane occupancy
    // is uneven (3, 2, 1) across the three lanes.
    const COLLISION_MODEL: PhaseSwimlaneModel = {
      phaseCode: 'R5.1',
      lanes: [
        { key: 'l0', label: 'Lane 0' },
        { key: 'l1', label: 'Lane 1' },
        { key: 'l2', label: 'Lane 2' },
      ],
      nodes: [
        { id: 'a', bpmnId: 'a', kind: 'task', col: 0, row: 0, label: 'A' },
        { id: 'b1', bpmnId: 'b1', kind: 'task', col: 1, row: 0, label: 'B1' },
        { id: 'b2', bpmnId: 'b2', kind: 'task', col: 1, row: 0, label: 'B2' },
        { id: 'b3', bpmnId: 'b3', kind: 'task', col: 1, row: 0, label: 'B3' },
        { id: 'c1', bpmnId: 'c1', kind: 'task', col: 0, row: 1, label: 'C1' },
        { id: 'c2', bpmnId: 'c2', kind: 'task', col: 0, row: 1, label: 'C2' },
        { id: 'd', bpmnId: 'd', kind: 'task', col: 1, row: 1, label: 'D' },
        { id: 'e', bpmnId: 'e', kind: 'task', col: 0, row: 2, label: 'E' },
      ],
      edges: [{ from: 'e', to: 'a', back: true }],
    };

    it('renders every node at a unique position (no two nodes share left+top)', () => {
      const { container } = render(<PhaseSwimlane model={COLLISION_MODEL} statusById={{}} />);
      const drawn = Array.from(
        container.querySelectorAll<HTMLElement>('.pb-swim-node, .pb-swim-event, .pb-swim-gate')
      );
      expect(drawn).toHaveLength(COLLISION_MODEL.nodes.length);
      const positions = drawn.map((el) => `${el.style.left}|${el.style.top}`);
      expect(new Set(positions).size).toBe(positions.length);
    });

    it('stacks a three-node cell into three distinct positions within their own lane span', () => {
      const { getByText } = render(<PhaseSwimlane model={COLLISION_MODEL} statusById={{}} />);
      const tops = ['B1', 'B2', 'B3'].map((label) => {
        const el = getByText(label).closest('.pb-swim-node') as HTMLElement;
        return parseFloat(el.style.top);
      });
      expect(new Set(tops).size).toBe(3);
      // Lane 0 holds the worst cell in the model (3 nodes) so it spans [0, 3*ROW_H).
      for (const top of tops) {
        expect(top).toBeGreaterThanOrEqual(0);
        expect(top).toBeLessThan(3 * 132);
      }
      // None of the three may spill into lane 1, which starts at 3*ROW_H.
      const laneOneNode = getByText('D').closest('.pb-swim-node') as HTMLElement;
      expect(parseFloat(laneOneNode.style.top)).toBeGreaterThanOrEqual(3 * 132);
    });

    it('keeps lane label heights equal to their band heights when lane occupancy is uneven', () => {
      const { container } = render(<PhaseSwimlane model={COLLISION_MODEL} statusById={{}} />);
      const labels = Array.from(container.querySelectorAll('.pb-swim-lane-label')) as HTMLElement[];
      const bands = Array.from(container.querySelectorAll('.pb-swim-band')) as HTMLElement[];
      expect(labels).toHaveLength(3);
      expect(bands).toHaveLength(3);
      for (let i = 0; i < labels.length; i++) {
        expect(labels[i].style.height).toBe(bands[i].style.height);
      }
      // Occupancy differs across lanes (3, 2, 1), so heights must not all be identical.
      const heights = new Set(bands.map((b) => b.style.height));
      expect(heights.size).toBeGreaterThan(1);
    });

    it('keeps back-edge bands below every lane even when lane heights vary', () => {
      const { container } = render(<PhaseSwimlane model={COLLISION_MODEL} statusById={{}} />);
      const paths = Array.from(container.querySelectorAll('svg.pb-swim-svg > path'));
      expect(paths).toHaveLength(1);
      const bandY = bandYOf(paths[0]);
      // Total lane height = 3*132 + 2*132 + 1*132 = 792; the band must sit below that.
      expect(bandY).toBeGreaterThanOrEqual(792);
    });
  });

  it('renders a no-collision model at exactly the pre-fix height (regression property)', () => {
    // MODEL has no cell holding more than one node, so every slots[row] === 1:
    // the collision-stacking arithmetic must collapse to the original
    // constant-ROW_H formula, bit-identical to before this change.
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const svg = container.querySelector('svg.pb-swim-svg')!;
    const bands = Array.from(container.querySelectorAll('.pb-swim-band')) as HTMLElement[];
    const labels = Array.from(container.querySelectorAll('.pb-swim-lane-label')) as HTMLElement[];
    expect(svg.getAttribute('height')).toBe(String(MODEL.lanes.length * 132));
    for (const b of bands) expect(b.style.height).toBe('132px');
    for (const l of labels) expect(l.style.height).toBe('132px');
  });
});

describe('PhaseSwimlane — caseworker additions', () => {
  // Col 0..4 so the call node's centre (col 3 → 3*240+120 = 840) can be
  // scrolled to; the lane keys mirror the Awb BPMNs.
  const AWB: PhaseSwimlaneModel = {
    phaseCode: 'AwbShellProcess',
    lanes: [
      { key: 'Lane_Behandelaar', label: 'Behandelaar', candidateGroups: ['caseworker'] },
      { key: 'Lane_Systeem', label: 'Systeem' },
    ],
    nodes: [
      { id: 's', bpmnId: 's', kind: 'start', col: 0, row: 1, label: 'Start' },
      { id: 'sc', bpmnId: 'sc', kind: 'script', col: 1, row: 1, label: 'Identificatie' },
      { id: 'r', bpmnId: 'r', kind: 'rule', col: 2, row: 1, label: 'Toets', dmn: 'AwbCheck' },
      { id: 'c', bpmnId: 'c', kind: 'call', col: 3, row: 0, label: 'Fase 4+5', calls: 'Sub' },
      { id: 't', bpmnId: 't', kind: 'task', col: 4, row: 0, label: 'Informeren' },
    ],
    edges: [],
  };

  it('badges script, rule and call nodes, and draws script and rule dashed', () => {
    const { container } = render(<PhaseSwimlane model={AWB} statusById={{}} />);
    const badge = (label: string) =>
      [...container.querySelectorAll('.pb-swim-node')]
        .find((n) => n.querySelector('.nlabel')?.textContent === label)!
        .querySelector('.cwp-kind')?.textContent;
    expect(badge('Identificatie')).toBe('script');
    expect(badge('Toets')).toBe('DMN');
    expect(badge('Fase 4+5')).toBe('deelproces');
    expect(badge('Informeren')).toBeUndefined();
    const nodes = [...container.querySelectorAll('.pb-swim-node')];
    expect(nodes[0].classList.contains('service')).toBe(true);
    expect(nodes[1].classList.contains('service')).toBe(true);
    expect(nodes[2].classList.contains('call')).toBe(true);
  });

  it('tints the user’s lanes and marks them "jouw rol"', () => {
    const { container } = render(
      <PhaseSwimlane model={AWB} statusById={{}} myLanes={new Set(['Lane_Behandelaar'])} />
    );
    const labels = [...container.querySelectorAll('.pb-swim-lane-label')];
    const bands = [...container.querySelectorAll('.pb-swim-band')];
    expect(labels.map((l) => l.classList.contains('cwp-mine'))).toEqual([true, false]);
    expect(bands.map((b) => b.classList.contains('cwp-mine'))).toEqual([true, false]);
    expect(labels[0].querySelector('.cwp-jij')?.textContent).toBe('jouw rol');
    expect(labels[1].querySelector('.cwp-jij')).toBeNull();
    // One look for every dashboard: no opt-in class any more.
    expect(container.querySelector('.pb-swim')!.classList.contains('cwp-swim')).toBe(false);
  });

  it('offers "open ↘" on a call node and reports the node', () => {
    const onOpenCall = vi.fn();
    const { getByRole } = render(
      <PhaseSwimlane model={AWB} statusById={{}} onOpenCall={onOpenCall} />
    );
    const btn = getByRole('button', { name: 'open deelproces Fase 4+5' });
    expect(btn.textContent).toBe('open ↘');
    fireEvent.click(btn);
    expect(onOpenCall).toHaveBeenCalledWith(expect.objectContaining({ id: 'c', calls: 'Sub' }));
  });

  it('scrolls horizontally to centre scrollToNodeId, clamped at 0', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    const { container, rerender } = render(
      <PhaseSwimlane model={AWB} statusById={{}} scrollToNodeId="c" />
    );
    const scroll = container.querySelector('.pb-swim-scroll') as HTMLElement;
    expect(scroll.scrollLeft).toBe(840 - 200);
    rerender(<PhaseSwimlane model={AWB} statusById={{}} scrollToNodeId="s" />);
    expect(scroll.scrollLeft).toBe(0);
    width.mockRestore();
  });
});

describe('edgeLabelText', () => {
  it.each([
    ['${completenessResult.isComplete == false}', 'isComplete = false'],
    ['${eligible != true}', 'eligible ≠ true'],
    ['${subsidyGranted == true && paymentRequired}', 'subsidyGranted = true en paymentRequired'],
    ['#{a.b || c}', 'b of c'],
    ['ja', 'ja'],
    ['Aanvraag volledig', 'Aanvraag volledig'],
  ])('%s → %s', (raw, shown) => {
    expect(edgeLabelText(raw)).toBe(shown);
  });
});

describe('PhaseSwimlane — roomy grid and readable edge labels', () => {
  const EXPR: PhaseSwimlaneModel = {
    ...MODEL,
    edges: [
      { from: 's', to: 't', label: '${completenessResult.isComplete == false}' },
      { from: 't', to: 'p', label: 'Ja' },
    ],
  };

  it('uses the roomy grid for every dashboard', () => {
    const { container } = render(<PhaseSwimlane model={MODEL} statusById={{}} />);
    const node = container.querySelector('.pb-swim-node') as HTMLElement;
    expect(node.style.width).toBe('184px');
    expect(node.style.height).toBe('84px');
    const svg = container.querySelector('svg.pb-swim-svg')!;
    expect(svg.getAttribute('height')).toBe(String(MODEL.lanes.length * 132));
  });

  it('shortens expression labels, with the full expression as tooltip', () => {
    const { container } = render(<PhaseSwimlane model={EXPR} statusById={{}} />);
    const labels = [...container.querySelectorAll('.pb-swim-edgelabel')];
    expect(labels[0].textContent).toBe('isComplete = false');
    expect(labels[0].getAttribute('title')).toBe('${completenessResult.isComplete == false}');
    expect(labels[1].textContent).toBe('Ja');
  });
});

describe('PhaseSwimlane — marks path (ProcessView)', () => {
  const LANES_MODEL: PhaseSwimlaneModel = {
    phaseCode: 'X',
    lanes: [
      { key: 'a', label: 'Lane A' },
      { key: 'empty', label: 'Lege lane' },
      { key: 'b', label: 'Lane B' },
    ],
    nodes: [
      { id: 't1', bpmnId: 't1', kind: 'task', col: 0, row: 0, label: 'Taak 1' },
      { id: 't2', bpmnId: 't2', kind: 'task', col: 1, row: 2, label: 'Taak 2' },
      { id: 't3', bpmnId: 't3', kind: 'task', col: 2, row: 2, label: 'Taak 3' },
      { id: 'Gateway_X', bpmnId: 'Gateway_X', kind: 'gateway', col: 3, row: 0, label: 'Gateway_X' },
      { id: 'g2', bpmnId: 'g2', kind: 'gateway', col: 4, row: 0, label: 'Akkoord?' },
    ],
    edges: [
      { from: 't1', to: 't2' },
      { from: 't2', to: 't3' },
      // Two outgoing edges each: both gateways are decisions (diamonds with a label).
      { from: 'Gateway_X', to: 'g2' },
      { from: 'Gateway_X', to: 't3' },
      { from: 'g2', to: 't2' },
      { from: 'g2', to: 't3' },
    ],
  };
  const marks = new Map([
    ['t1', 'mine' as const],
    ['t2', 'claimed' as const],
    ['t3', 'open' as const],
  ]);
  const draw = (extra: Partial<Parameters<typeof PhaseSwimlane>[0]> = {}) =>
    render(<PhaseSwimlane model={LANES_MODEL} statusById={{}} marks={marks} {...extra} />);

  it('gives a lane without nodes a slim 44px row, marked data-lane-empty', () => {
    const { container } = draw();
    const labels = [...container.querySelectorAll<HTMLElement>('.pb-swim-lane-label')];
    expect(labels.map((l) => l.style.height)).toEqual(['132px', '44px', '132px']);
    expect(labels[1].hasAttribute('data-lane-empty')).toBe(true);
    expect(labels[0].hasAttribute('data-lane-empty')).toBe(false);
  });

  it('keeps edges on their nodes across a slim lane', () => {
    const { container } = draw();
    const t2 = container.querySelector<HTMLElement>('[data-node-id="t2"]')!;
    const centreY = parseFloat(t2.style.top) + parseFloat(t2.style.height) / 2;
    const path = container.querySelector('.pb-swim-svg > path')!.getAttribute('d')!;
    // t1 → t2: ends with "H <x>" at t2's centre line, reached by "V <centreY>".
    expect(path).toContain(`V ${centreY}`);
  });

  it('tabs mine "jouw taak" and claimed "geclaimd"; open gets no tab', () => {
    const { container } = draw();
    const tab = (id: string) =>
      container.querySelector(`[data-node-id="${id}"] .pb-swim-inprogress`)?.textContent;
    expect(tab('t1')).toBe('jouw taak');
    expect(tab('t2')).toBe('geclaimd');
    expect(tab('t3')).toBeUndefined();
    expect(container.querySelector('[data-node-id="t1"]')!.getAttribute('data-mark')).toBe('mine');
    expect(container.querySelector('[data-node-id="t2"] .pb-swim-inprogress')!.classList).toContain(
      'other'
    );
  });

  it('outlines the focus node unless it is mine', () => {
    const { container, rerender } = draw({ focusNodeId: 't3' });
    expect(container.querySelector('[data-node-id="t3"]')!.classList).toContain('pv-focus');
    rerender(<PhaseSwimlane model={LANES_MODEL} statusById={{}} marks={marks} focusNodeId="t1" />);
    expect(container.querySelector('[data-node-id="t1"]')!.classList).not.toContain('pv-focus');
  });

  it('hides a gateway label that is only its element id, keeps a real name', () => {
    const { container } = draw();
    expect(container.querySelector('[data-node-id="Gateway_X"] .gl')).toBeNull();
    expect(container.querySelector('[data-node-id="g2"] .gl')!.textContent).toBe('Akkoord?');
  });

  it('tints my lanes and tags them "jouw rol"', () => {
    const { container } = draw({ myLanes: new Set(['b']) });
    const labels = container.querySelectorAll('.pb-swim-lane-label');
    expect(labels[2].classList).toContain('cwp-mine');
    expect(labels[2].querySelector('.cwp-jij')!.textContent).toBe('jouw rol');
  });

  it('draws an all-empty model with slim lanes and no NaN', () => {
    const { container } = render(
      <PhaseSwimlane
        model={{
          phaseCode: 'X',
          lanes: [
            { key: 'a', label: 'A' },
            { key: 'b', label: 'B' },
          ],
          nodes: [],
          edges: [],
        }}
        statusById={{}}
        marks={new Map()}
      />
    );
    const canvas = container.querySelector<HTMLElement>('.pb-swim-canvas')!;
    expect(canvas.style.height).toBe('88px');
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
  });

  it('marks a node with a document footer has-docs, so its label clamps shorter', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        {
          id: 'd',
          bpmnId: 'd',
          kind: 'task',
          col: 0,
          row: 0,
          label: 'Met document',
          docs: ['Beschikking'],
        },
        { id: 'n', bpmnId: 'n', kind: 'task', col: 1, row: 0, label: 'Zonder document' },
      ],
      edges: [],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    expect(container.querySelector('[data-node-id="d"]')!.classList).toContain('has-docs');
    expect(container.querySelector('[data-node-id="n"]')!.classList).not.toContain('has-docs');
  });

  // #498 item 7: a linked (B/B+) document is drawn too. R2.2's "Opstellen
  // concept VO" moved the Ontwerptoelichting to linkedDocumentRef, and its
  // node lost the badge.
  it('draws linked documents in the footer, marked as linked, after the generated ones', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        {
          id: 'b',
          bpmnId: 'b',
          kind: 'task',
          col: 0,
          row: 0,
          label: 'Opstellen concept VO',
          docs: ['Objectenboom'],
          linkedDocs: ['Ontwerptoelichting'],
        },
        {
          id: 'o',
          bpmnId: 'o',
          kind: 'task',
          col: 1,
          row: 0,
          label: 'Alleen gekoppeld',
          linkedDocs: ['PSU-presentatie'],
        },
      ],
      edges: [],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    const both = container.querySelector('[data-node-id="b"]')!;
    expect([...both.querySelectorAll('.ndoc')].map((e) => e.textContent)).toEqual([
      'Objectenboom',
      'Ontwerptoelichting',
    ]);
    expect(both.querySelector('.ndoc-linked')!.textContent).toBe('Ontwerptoelichting');
    const only = container.querySelector('[data-node-id="o"]')!;
    expect(only.classList).toContain('has-docs');
    expect(only.querySelector('.ndoc-linked')!.getAttribute('title')).toMatch(/eDOCS/);
  });

  it('uses the roomy grid on the marks path', () => {
    const { container } = draw();
    const t1 = container.querySelector<HTMLElement>('[data-node-id="t1"]')!;
    expect(t1.style.width).toBe('184px');
    expect(t1.style.height).toBe('84px');
  });
});

describe('PhaseSwimlane — gateway shapes', () => {
  it('draws a decision as a ? diamond, split and join as captioned bars, a merge as a dot', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        { id: 'd', bpmnId: 'd', kind: 'gateway', col: 0, row: 0, label: 'Akkoord?' },
        { id: 's', bpmnId: 's', kind: 'parallel', col: 1, row: 0, label: 's' },
        { id: 'a', bpmnId: 'a', kind: 'task', col: 2, row: 0, label: 'A' },
        { id: 'b', bpmnId: 'b', kind: 'task', col: 2, row: 0, label: 'B' },
        { id: 'j', bpmnId: 'j', kind: 'parallel', col: 3, row: 0, label: 'j' },
        { id: 'm', bpmnId: 'm', kind: 'gateway', col: 4, row: 0, label: 'm' },
      ],
      edges: [
        { from: 'd', to: 's' },
        { from: 'd', to: 'm' },
        { from: 's', to: 'a' },
        { from: 's', to: 'b' },
        { from: 'a', to: 'j' },
        { from: 'b', to: 'j' },
        { from: 'j', to: 'm' },
      ],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    const g = (id: string) => container.querySelector(`[data-node-id="${id}"]`)!;
    expect(g('d').getAttribute('data-gateway')).toBe('decision');
    expect(g('d').querySelector('.gx')!.textContent).toBe('?');
    expect(g('s').classList).toContain('pb-swim-bar');
    expect(g('s').textContent).toBe('tegelijk');
    expect(g('j').textContent).toBe('alles klaar');
    expect(g('m').classList).toContain('pb-swim-merge');
    expect(g('m').textContent).toBe('');
  });

  it('attaches edges to a bar edge, not a diamond tip', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        { id: 's', bpmnId: 's', kind: 'parallel', col: 0, row: 0, label: 's' },
        { id: 'a', bpmnId: 'a', kind: 'task', col: 1, row: 0, label: 'A' },
        { id: 'b', bpmnId: 'b', kind: 'task', col: 1, row: 0, label: 'B' },
      ],
      edges: [
        { from: 's', to: 'a' },
        { from: 's', to: 'b' },
      ],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    const d = container.querySelector('.pb-swim-svg > path')!.getAttribute('d')!;
    // column 0 centre is 120 (COL_W 240 / 2); the bar is 8 wide, so the edge starts at 124.
    expect(d.startsWith('M 124 ')).toBe(true);
  });
});

describe('PhaseSwimlane — decision diamond', () => {
  it('keeps the gate upright with the diamond as its own element, so the label sits above it', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        { id: 'd', bpmnId: 'd', kind: 'gateway', col: 0, row: 0, label: 'Akkoord?' },
        { id: 'a', bpmnId: 'a', kind: 'task', col: 1, row: 0, label: 'A' },
        { id: 'b', bpmnId: 'b', kind: 'task', col: 1, row: 0, label: 'B' },
      ],
      edges: [
        { from: 'd', to: 'a' },
        { from: 'd', to: 'b' },
      ],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    const gate = container.querySelector('[data-node-id="d"]')!;
    expect(gate.querySelector(':scope > .gd')).not.toBeNull();
    expect(gate.querySelector(':scope > .gl')!.textContent).toBe('Akkoord?');
    expect(gate.querySelector('.gd .gl')).toBeNull();
  });
});

describe('PhaseSwimlane — vertical edge attachment', () => {
  it('ends a rework edge at the bottom of a merge dot, not a task-height below its centre', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        { id: 'm', bpmnId: 'm', kind: 'gateway', col: 0, row: 0, label: 'm' },
        { id: 't', bpmnId: 't', kind: 'task', col: 1, row: 0, label: 'T' },
        { id: 'x', bpmnId: 'x', kind: 'task', col: 2, row: 0, label: 'X' },
      ],
      edges: [
        { from: 'm', to: 't' },
        { from: 'x', to: 'm', back: true },
        { from: 't', to: 'm', back: true },
      ],
    };
    const { container } = render(<PhaseSwimlane model={model} statusById={{}} marks={new Map()} />);
    const back = [...container.querySelectorAll('.pb-swim-svg > path')].map((p) =>
      p.getAttribute('d')!
    )[1];
    // Row centre 66; the 14px dot rotated 45° reaches 7·√2 ≈ 9.9px below it.
    const endY = Number(back.trim().split(/\s+/).pop());
    expect(endY).toBeCloseTo(66 + 7 * Math.SQRT2, 1);
  });
});

describe('PhaseSwimlane — open tasks', () => {
  it('outlines every task node that is not the viewer own: open (no tab) and claimed by a colleague', () => {
    const model: PhaseSwimlaneModel = {
      phaseCode: 'X',
      lanes: [{ key: 'l', label: 'L' }],
      nodes: [
        { id: 'o', bpmnId: 'o', kind: 'task', col: 0, row: 0, label: 'Open' },
        { id: 'c', bpmnId: 'c', kind: 'task', col: 1, row: 0, label: 'Claimed' },
      ],
      edges: [],
    };
    const { container } = render(
      <PhaseSwimlane
        model={model}
        statusById={{}}
        marks={
          new Map([
            ['o', 'open'],
            ['c', 'claimed'],
          ])
        }
      />
    );
    const open = container.querySelector('[data-node-id="o"]')!;
    expect(open.classList).toContain('pv-focus');
    expect(open.querySelector('.pb-swim-inprogress')).toBeNull();
    expect(container.querySelector('[data-node-id="c"]')!.classList).toContain('pv-focus');
  });
});
