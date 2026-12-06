import { describe, expect, it } from 'vitest';
import { updateProposal, useReview } from '../src/store/fieldDetect';
import type { Proposal } from '../src/lib/formDetect';

const proposal = (o: Partial<Proposal>): Proposal => ({ id: 'p1', page: 0, kind: 'text', name: 'Name', label: 'Name', rect: { x: 0, y: 0, w: 100, h: 20 }, ...o }) as Proposal;
const review = (p: Proposal) => useReview.setState({ review: { proposals: [p], selected: null, tab: 't', pages: '' } });
const current = () => useReview.getState().review!.proposals[0];

describe('editing a detected field before accepting it', () => {
  it('keeps a typed name as typed, apart from dots and surrounding spaces', () => {
    review(proposal({}));
    updateProposal('p1', { name: ' first_name ' });
    expect(current().name).toBe('first_name');
    updateProposal('p1', { name: 'address.street' });
    expect(current().name).toBe('address street');
    updateProposal('p1', { name: '   ' });
    expect(current().name).toBe('address street');
  });

  it('adds the date hint when the type becomes a date, and takes it off again', () => {
    review(proposal({ name: 'Birthday' }));
    updateProposal('p1', { kind: 'date' });
    expect(current()).toMatchObject({ kind: 'date', name: 'Birthday_date' });
    updateProposal('p1', { kind: 'text' });
    expect(current()).toMatchObject({ kind: 'text', name: 'Birthday' });
    review(proposal({ name: 'Date of birth' }));
    updateProposal('p1', { kind: 'date' });
    expect(current().name).toBe('Date of birth');
  });
});
