import { TemplateAction } from '@backstage/plugin-scaffolder-node';
import { createAllocateMonolithicHostAction } from './scaffolderMonolithicAllocate';
import {
  MonolithicHostAllocator,
  parseMonolithicAllocation,
} from './monolithicStatus';

const allocation = {
  created: true,
  port: 18082,
  imageRepository: 'docker.io/central/orders-mono',
  network: 'bridge',
};

async function run(
  allocator: { allocate: jest.Mock } | undefined,
  dockerHubAccount = 'central',
) {
  const output: Record<string, unknown> = {};
  const action = createAllocateMonolithicHostAction({
    allocator,
    dockerHubAccount,
  }) as unknown as TemplateAction;
  await action.handler({
    input: { repositoryName: 'orders-mono' },
    output(name: string, value: unknown) {
      output[name] = value;
    },
    task: { id: 'mono-task' },
    logger: { info: jest.fn() },
  } as any);
  return output;
}

describe('portal:monolithic:allocate-host', () => {
  it('outputs the host-chosen port', async () => {
    const allocator = { allocate: jest.fn().mockResolvedValue(allocation) };
    await expect(run(allocator)).resolves.toEqual({
      port: 18082,
      created: true,
    });
    expect(allocator.allocate).toHaveBeenCalledWith('orders-mono');
  });

  it('reuses an existing allocation on retry', async () => {
    const allocator = {
      allocate: jest.fn().mockResolvedValue({ ...allocation, created: false }),
    };
    await expect(run(allocator)).resolves.toEqual({
      port: 18082,
      created: false,
    });
  });

  it('refuses an allocation for another image account', async () => {
    const allocator = {
      allocate: jest.fn().mockResolvedValue({
        ...allocation,
        imageRepository: 'docker.io/other/orders-mono',
      }),
    };
    await expect(run(allocator)).rejects.toThrow(/expected docker.io\/central/);
  });

  it('fails clearly when the control key is not configured', async () => {
    await expect(run(undefined)).rejects.toThrow(/not configured/);
  });

  it('wraps host failures with retry guidance', async () => {
    const allocator = {
      allocate: jest.fn().mockRejectedValue(new Error('No free port')),
    };
    await expect(run(allocator)).rejects.toThrow(
      /taskId=mono-task.*retry this task/,
    );
  });
});

describe('parseMonolithicAllocation', () => {
  it('accepts the helper report', () => {
    expect(
      parseMonolithicAllocation(
        JSON.stringify({ state: 'allocated', ...allocation }),
      ),
    ).toEqual(allocation);
  });

  it.each([
    'not json',
    '[]',
    JSON.stringify({ state: 'allocated', ...allocation, port: 80 }),
    JSON.stringify({ state: 'allocated', ...allocation, port: '18082' }),
    JSON.stringify({
      state: 'allocated',
      ...allocation,
      imageRepository: 'evil.io/x/y',
    }),
    JSON.stringify({ ...allocation, state: 'absent' }),
  ])('rejects %s', stdout => {
    expect(() => parseMonolithicAllocation(stdout)).toThrow(
      'Docker host returned invalid allocation',
    );
  });

  it('rejects invalid app names before contacting the host', async () => {
    await expect(
      new MonolithicHostAllocator({}).allocate('../etc'),
    ).rejects.toThrow('Invalid application name');
    await expect(
      new MonolithicHostAllocator({}).allocate('ok-app'),
    ).rejects.toThrow('Docker host allocator is not configured');
  });
});
