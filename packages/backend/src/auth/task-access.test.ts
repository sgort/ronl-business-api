import { mayWorkTask } from './task-access';

const user = { userId: 'u-1', roles: ['rip-projectleider', 'caseworker'] };

describe('mayWorkTask', () => {
  it('admits a member of one of the candidate groups', () => {
    const candidates = { groups: ['rip-ao', 'rip-projectleider'], users: [] };
    expect(mayWorkTask(user, {}, candidates)).toBe(true);
  });

  it('refuses a colleague outside the candidate groups', () => {
    expect(mayWorkTask(user, {}, { groups: ['rip-manager-pb'], users: [] })).toBe(false);
  });

  it('compares group names exactly', () => {
    expect(mayWorkTask(user, {}, { groups: ['rip-projectleider-extern'], users: [] })).toBe(false);
  });

  it('admits a person named as candidate, and nobody else', () => {
    expect(mayWorkTask(user, {}, { groups: [], users: ['u-1'] })).toBe(true);
    expect(mayWorkTask(user, {}, { groups: [], users: ['u-2'] })).toBe(false);
  });

  it('admits the person the task is assigned to, without a candidate group', () => {
    expect(mayWorkTask(user, { assignee: 'u-1' }, { groups: [], users: [] })).toBe(true);
  });

  it('keeps a claimed task open to the rest of its group', () => {
    const candidates = { groups: ['rip-projectleider'], users: [] };
    expect(mayWorkTask(user, { assignee: 'u-2' }, candidates)).toBe(true);
  });

  it('refuses a task that names nobody', () => {
    expect(mayWorkTask(user, {}, { groups: [], users: [] })).toBe(false);
    expect(mayWorkTask(user, { assignee: 'u-2' }, { groups: [], users: [] })).toBe(false);
  });

  it('refuses a token without roles', () => {
    const noRoles = { userId: 'u-1' } as unknown as typeof user;
    expect(mayWorkTask(noRoles, {}, { groups: ['caseworker'], users: [] })).toBe(false);
  });
});
