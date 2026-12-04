import { createHash, randomUUID } from 'node:crypto';
import {
  coreServices,
  createServiceFactory,
  createServiceRef,
  DatabaseService,
} from '@backstage/backend-plugin-api';
import { DatabaseManager } from '@backstage/backend-defaults/database';
import {
  AuthenticationError,
  ConflictError,
  NotAllowedError,
} from '@backstage/errors';

type Client = Awaited<ReturnType<DatabaseService['getClient']>>;
export type PortalIdentity = {
  entityRef: string;
  issuer: string;
  subject: string;
  isAdmin: boolean;
};
export type PortalProject = {
  projectId: string;
  appName: string;
  createdBySub: string;
  issuer: string;
  actorEntityRef: string;
  catalogOwner: string;
  taskId: string;
  appRepoId?: number;
  entityRef: string;
  gitopsPath: string;
  namespace: string;
  environment: string;
  services: string[];
  createdAt: string;
  state: string;
};
export const identityKey = (
  identity: Pick<PortalIdentity, 'issuer' | 'subject'>,
) =>
  createHash('sha256')
    .update(`${identity.issuer}\0${identity.subject}`)
    .digest('hex');

export class PortalRegistry {
  constructor(private readonly db: Client) {}

  async initialize() {
    // A single root service runs this migration before any consumer is initialized.
    if (!(await this.db.schema.hasTable('portal_identities'))) {
      await this.db.schema.createTable('portal_identities', t => {
        t.string('identity_key', 64).primary();
        t.string('entity_ref', 255).notNullable().unique();
        t.text('issuer').notNullable();
        t.string('subject', 255).notNullable();
        t.boolean('is_admin').notNullable();
        t.string('last_login', 40).notNullable();
      });
    }
    if (!(await this.db.schema.hasTable('portal_projects'))) {
      await this.db.schema.createTable('portal_projects', t => {
        t.string('project_id', 36).primary();
        t.string('app_name', 100).notNullable().unique();
        t.string('task_id', 255).notNullable().unique();
        t.string('identity_key', 64).notNullable();
        t.text('data').notNullable();
      });
    }
    if (!(await this.db.schema.hasTable('portal_audit'))) {
      await this.db.schema.createTable('portal_audit', t => {
        t.increments('id').primary();
        t.string('occurred_at', 40).notNullable();
        t.string('actor_ref', 255).notNullable();
        t.string('event', 80).notNullable();
        t.text('data').notNullable();
      });
    }
    if (!(await this.db.schema.hasTable('portal_reports'))) {
      await this.db.schema.createTable('portal_reports', t => {
        t.string('id', 36).primary();
        t.string('app_name', 100).notNullable();
        t.string('identity_key', 64).notNullable();
        t.string('created_at', 40).notNullable();
        t.text('data').notNullable();
      });
    }
  }

  async bindIdentity(identity: PortalIdentity) {
    const key = identityKey(identity);
    await this.db.transaction(async trx => {
      const byRef = await trx('portal_identities')
        .where('entity_ref', identity.entityRef)
        .first();
      const byKey = await trx('portal_identities')
        .where('identity_key', key)
        .first();
      if (
        (byRef && byRef.identity_key !== key) ||
        (byKey && byKey.entity_ref !== identity.entityRef)
      ) {
        throw new AuthenticationError(
          'OIDC identity conflicts with an existing catalog binding; contact an administrator',
        );
      }
      await trx('portal_identities')
        .insert({
          identity_key: key,
          entity_ref: identity.entityRef,
          issuer: identity.issuer,
          subject: identity.subject,
          is_admin: identity.isAdmin,
          last_login: new Date().toISOString(),
        })
        .onConflict('identity_key')
        .merge(['is_admin', 'last_login']);
      await trx('portal_audit').insert({
        occurred_at: new Date().toISOString(),
        actor_ref: identity.entityRef,
        event: 'identity.login',
        data: JSON.stringify({ identityKey: key }),
      });
    });
  }

  async identity(entityRef: string): Promise<PortalIdentity> {
    const row = await this.db('portal_identities')
      .where('entity_ref', entityRef.toLowerCase())
      .first();
    if (!row)
      throw new NotAllowedError(
        'Sign in through Keycloak to establish a verified identity',
      );
    return {
      entityRef: row.entity_ref,
      issuer: row.issuer,
      subject: row.subject,
      isAdmin: Boolean(row.is_admin),
    };
  }

  async reserve(
    identity: PortalIdentity,
    input: {
      appName: string;
      catalogOwner: string;
      taskId: string;
    },
  ): Promise<PortalProject> {
    if (
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.appName) ||
      input.appName.length > 40
    ) {
      throw new ConflictError('Project application name is invalid');
    }
    const project: PortalProject = {
      projectId: randomUUID(),
      appName: input.appName,
      createdBySub: identity.subject,
      issuer: identity.issuer,
      actorEntityRef: identity.entityRef,
      catalogOwner: input.catalogOwner,
      taskId: input.taskId,
      entityRef: `component:default/${input.appName}`,
      gitopsPath: `apps/${input.appName}`,
      namespace: `demo-${input.appName}`,
      environment: 'development',
      services: [],
      createdAt: new Date().toISOString(),
      state: 'access-pending',
    };
    await this.db.transaction(async trx => {
      await trx('portal_projects')
        .insert({
          project_id: project.projectId,
          app_name: project.appName,
          task_id: project.taskId,
          identity_key: identityKey(identity),
          data: JSON.stringify(project),
        })
        .onConflict('app_name')
        .ignore();
      const row = await trx('portal_projects')
        .where('app_name', project.appName)
        .first();
      const existing: PortalProject = JSON.parse(row.data);
      if (
        row.identity_key !== identityKey(identity) ||
        existing.taskId !== input.taskId ||
        existing.catalogOwner !== input.catalogOwner
      ) {
        throw new ConflictError(
          'Project name belongs to another application request; choose another name',
        );
      }
      Object.assign(project, existing);
      await trx('portal_audit').insert({
        occurred_at: new Date().toISOString(),
        actor_ref: identity.entityRef,
        event: 'project.reserve',
        data: JSON.stringify({
          projectId: existing.projectId,
          taskId: input.taskId,
        }),
      });
    });
    return project;
  }

  async project(appName: string): Promise<PortalProject | undefined> {
    const row = await this.db('portal_projects')
      .where('app_name', appName)
      .first();
    return row ? JSON.parse(row.data) : undefined;
  }

  async list(identity: PortalIdentity): Promise<PortalProject[]> {
    const query = this.db('portal_projects').select('data').orderBy('app_name');
    if (!identity.isAdmin) query.where('identity_key', identityKey(identity));
    return (await query).map(row => JSON.parse(row.data));
  }

  async authorizedProject(identity: PortalIdentity, appName: string) {
    const project = await this.project(appName);
    if (
      !project ||
      (!identity.isAdmin &&
        identityKey(identity) !==
          identityKey({
            issuer: project.issuer,
            subject: project.createdBySub,
          }))
    ) {
      throw new NotAllowedError('Project access denied');
    }
    return project;
  }

  async configureProject(
    identity: PortalIdentity,
    appName: string,
    input: {
      appRepoId?: number;
      environment: string;
      services: string[];
    },
  ) {
    const project = await this.authorizedProject(identity, appName);
    if (
      project.appRepoId &&
      input.appRepoId &&
      project.appRepoId !== input.appRepoId
    )
      throw new ConflictError('Immutable app repository ID does not match');
    if (
      (input.appRepoId !== undefined &&
        (!Number.isSafeInteger(input.appRepoId) || input.appRepoId < 1)) ||
      !['development', 'staging', 'production'].includes(input.environment) ||
      !input.services.length ||
      input.services.length > 20 ||
      new Set(input.services).size !== input.services.length ||
      input.services.some(
        service =>
          !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(service) ||
          service.length > 40,
      )
    ) {
      throw new ConflictError('Invalid project runtime mapping');
    }
    const updated = { ...project, ...input };
    await this.db.transaction(async trx => {
      await trx('portal_projects')
        .where('project_id', project.projectId)
        .update({ data: JSON.stringify(updated) });
      await trx('portal_audit').insert({
        occurred_at: new Date().toISOString(),
        actor_ref: identity.entityRef,
        event: 'project.configure',
        data: JSON.stringify({
          projectId: project.projectId,
          appRepoId: input.appRepoId,
        }),
      });
    });
    return updated;
  }

  /** Records an operator-visible event. Callers must never pass values. */
  async recordAudit(
    identity: PortalIdentity,
    event: string,
    data: Record<string, string | number>,
  ) {
    await this.db('portal_audit').insert({
      occurred_at: new Date().toISOString(),
      actor_ref: identity.entityRef,
      event,
      data: JSON.stringify(data),
    });
  }

  async audit(identity: PortalIdentity) {
    if (!identity.isAdmin)
      throw new NotAllowedError('Administrator access required');
    return this.db('portal_audit').orderBy('id', 'desc').limit(100);
  }

  async saveReport(identity: PortalIdentity, appName: string, report: unknown) {
    await this.authorizedProject(identity, appName);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    await this.db.transaction(async trx => {
      await trx('portal_reports')
        .where(
          'created_at',
          '<',
          new Date(Date.now() - 86_400_000).toISOString(),
        )
        .delete();
      await trx('portal_reports').insert({
        id,
        app_name: appName,
        identity_key: identityKey(identity),
        created_at: createdAt,
        data: JSON.stringify(report),
      });
      await trx('portal_audit').insert({
        occurred_at: createdAt,
        actor_ref: identity.entityRef,
        event: 'ai.analysis',
        data: JSON.stringify({ reportId: id, appName }),
      });
    });
    return id;
  }

  async purgeExpired() {
    await this.db('portal_reports')
      .where('created_at', '<', new Date(Date.now() - 86_400_000).toISOString())
      .delete();
    await this.db('portal_audit')
      .where(
        'occurred_at',
        '<',
        new Date(Date.now() - 30 * 86_400_000).toISOString(),
      )
      .delete();
  }

  async report(identity: PortalIdentity, id: string) {
    const row = await this.db('portal_reports')
      .where('id', id)
      .where(
        'created_at',
        '>=',
        new Date(Date.now() - 86_400_000).toISOString(),
      )
      .first();
    if (
      !row ||
      (!identity.isAdmin && row.identity_key !== identityKey(identity))
    )
      throw new NotAllowedError('Report access denied');
    await this.authorizedProject(identity, row.app_name);
    return JSON.parse(row.data);
  }
  async deleteReport(identity: PortalIdentity, id: string) {
    await this.report(identity, id);
    await this.db('portal_reports').where('id', id).delete();
  }
}

export const portalRegistryRef = createServiceRef<PortalRegistry>({
  id: 'portal.registry',
  scope: 'root',
});
export const portalRegistryFactory = createServiceFactory({
  service: portalRegistryRef,
  deps: {
    config: coreServices.rootConfig,
    logger: coreServices.rootLogger,
    lifecycle: coreServices.rootLifecycle,
  },
  async factory({ config, logger, lifecycle }) {
    const db = await DatabaseManager.fromConfig(config, {
      rootLogger: logger,
      rootLifecycle: lifecycle,
    })
      .forPlugin('portal-registry', { logger, lifecycle })
      .getClient();
    const registry = new PortalRegistry(db);
    await registry.initialize();
    return registry;
  },
});
