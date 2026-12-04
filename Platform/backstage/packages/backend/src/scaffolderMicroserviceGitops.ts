import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

import { InputError } from '@backstage/errors';
import { createTemplateAction } from '@backstage/plugin-scaffolder-node';

import {
  MicroserviceInput,
  SERVICE_RUNTIMES,
  validateMicroserviceInput,
} from './scaffolderMicroserviceInput';

const DOCKER_HUB_ACCOUNT_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export type MicroserviceGitopsOptions = {
  dockerHubAccount?: string;
  publicBaseUrl?: string;
};

function safeWorkspacePath(workspacePath: string, childPath: string) {
  if (isAbsolute(childPath)) {
    throw new InputError('GitOps targetPath must be relative');
  }
  const workspace = resolve(workspacePath);
  const target = resolve(workspace, childPath);
  const fromWorkspace = relative(workspace, target);
  if (fromWorkspace === '..' || fromWorkspace.startsWith('../')) {
    throw new InputError('GitOps targetPath must stay inside the workspace');
  }
  return target;
}

function deploymentYaml(input: {
  appName: string;
  serviceName: string;
  namespace: string;
  environment: string;
  image: string;
}) {
  const workloadName = `${input.appName}-${input.serviceName}`;
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${workloadName}
  namespace: ${input.namespace}
  labels:
    app.kubernetes.io/name: ${workloadName}
    app.kubernetes.io/part-of: ${input.appName}
    app.kubernetes.io/managed-by: argocd
spec:
  replicas: 1
  revisionHistoryLimit: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: ${workloadName}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: ${workloadName}
        app.kubernetes.io/part-of: ${input.appName}
    spec:
      containers:
        - name: ${input.serviceName}
          # K04 may replace only this field, after the image was pushed.
          image: ${input.image}
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 8080
              protocol: TCP
            - name: metrics
              containerPort: 9090
              protocol: TCP
          # Runtime variables from Vault kv/apps/micro/<namespace>/<service>,
          # synced by runtime-secret.yaml. Explicit env below wins on conflict.
          envFrom:
            - secretRef:
                name: ${workloadName}-runtime
                optional: true
          env:
            - name: APP_NAME
              value: ${input.appName}
            - name: SERVICE_NAME
              value: ${input.serviceName}
            - name: APP_ENVIRONMENT
              value: ${input.environment}
          readinessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 2
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /health
              port: http
            initialDelaySeconds: 10
            periodSeconds: 10
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
`;
}

const RUNTIME_SECRET_STORE = 'vault-runtime';

function runtimeSecretYaml(
  appName: string,
  serviceName: string,
  namespace: string,
) {
  const workloadName = `${appName}-${serviceName}`;
  return `apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: ${workloadName}-runtime
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: ${workloadName}
    app.kubernetes.io/part-of: ${appName}
spec:
  refreshInterval: 1m
  secretStoreRef:
    kind: SecretStore
    name: ${RUNTIME_SECRET_STORE}
  target:
    name: ${workloadName}-runtime
    creationPolicy: Owner
  dataFrom:
    - extract:
        key: apps/micro/${namespace}/${serviceName}
`;
}

function serviceYaml(appName: string, serviceName: string, namespace: string) {
  const workloadName = `${appName}-${serviceName}`;
  return `apiVersion: v1
kind: Service
metadata:
  name: ${workloadName}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: ${workloadName}
    app.kubernetes.io/part-of: ${appName}
  annotations:
    prometheus.io/scrape: "true"
    prometheus.io/path: /metrics
    prometheus.io/port: "9090"
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: ${workloadName}
  ports:
    - name: http
      port: 80
      targetPort: http
      protocol: TCP
    - name: metrics
      port: 9090
      targetPort: metrics
      protocol: TCP
`;
}

function publicRouteYaml(
  appName: string,
  serviceName: string,
  namespace: string,
) {
  const workloadName = `${appName}-${serviceName}`;
  const middlewareName = `${serviceName}-strip`;
  const prefix = `/apps/${appName}/${serviceName}`;
  return `apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: ${middlewareName}
  namespace: ${namespace}
spec:
  stripPrefix:
    prefixes:
      - ${prefix}
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: ${workloadName}
  namespace: ${namespace}
  annotations:
    portal.internal/exposure: public
    traefik.ingress.kubernetes.io/router.middlewares: ${namespace}-${middlewareName}@kubernetescrd
spec:
  ingressClassName: traefik
  rules:
    - http:
        paths:
          - path: ${prefix}
            pathType: Prefix
            backend:
              service:
                name: ${workloadName}
                port:
                  number: 80
`;
}

export function createRenderMicroserviceGitopsAction(
  options: MicroserviceGitopsOptions,
) {
  return createTemplateAction({
    id: 'portal:microservice:render-gitops',
    description:
      'Renders an app path for the shared GitOps repository without publishing it.',
    schema: {
      input: {
        appName: z => z.string().min(2).max(40),
        description: z => z.string().min(10).max(200),
        owner: z => z.string().min(1),
        system: z => z.string().min(1),
        environment: z => z.enum(['development', 'staging', 'production']),
        services: z =>
          z
            .array(
              z.object({
                name: z.string().min(2).max(40),
                description: z.string().min(3).max(200),
                runtime: z.enum(SERVICE_RUNTIMES),
                exposure: z.enum(['auto', 'public', 'internal']).optional(),
              }),
            )
            .min(1),
        targetPath: z => z.string().default('gitops'),
      },
      output: {
        gitopsPath: z => z.string(),
        namespace: z => z.string(),
        imageUpdateFiles: z => z.array(z.string()),
        initialImagesReady: z => z.boolean(),
        publicUrls: z => z.string(),
      },
    },
    async handler(ctx) {
      const parsed = validateMicroserviceInput(ctx.input as MicroserviceInput);
      const dockerHubAccount = options.dockerHubAccount?.trim();
      if (
        !dockerHubAccount ||
        !DOCKER_HUB_ACCOUNT_PATTERN.test(dockerHubAccount)
      ) {
        throw new InputError(
          'The shared Docker Hub account is not configured correctly',
        );
      }

      const requestedTarget = ctx.input.targetPath ?? './gitops';
      if (requestedTarget !== './gitops' && requestedTarget !== 'gitops') {
        throw new InputError('GitOps targetPath must be ./gitops');
      }
      const targetRoot = safeWorkspacePath(ctx.workspacePath, requestedTarget);
      const appRelativePath = `apps/${parsed.appName}`;
      const appRoot = safeWorkspacePath(targetRoot, appRelativePath);
      const namespace = `demo-${parsed.appName}`;
      const resources: string[] = [];
      const imageUpdateFiles: string[] = [];
      const publicServices = parsed.services.filter(
        service =>
          service.exposure === 'public' ||
          (service.exposure !== 'internal' && service.name === 'api'),
      );
      const publicBaseUrl = options.publicBaseUrl?.replace(/\/$/, '');
      if (
        publicServices.length &&
        (!publicBaseUrl || !/^https?:\/\/[^/]+$/.test(publicBaseUrl))
      ) {
        throw new InputError(
          'Public portal base URL is not configured correctly',
        );
      }

      for (const service of parsed.services) {
        if (`${parsed.appName}-${service.name}`.length > 63) {
          throw new InputError(
            `Kubernetes name '${parsed.appName}-${service.name}' exceeds 63 characters`,
          );
        }
      }

      await mkdir(resolve(targetRoot, 'apps'), { recursive: true });
      try {
        await mkdir(appRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new InputError(
            `GitOps path '${appRelativePath}' already exists; it will not be overwritten`,
          );
        }
        throw error;
      }
      for (const service of parsed.services) {
        const serviceRelativePath = `services/${service.name}`;
        const serviceRoot = safeWorkspacePath(appRoot, serviceRelativePath);
        const image = `docker.io/${dockerHubAccount}/${parsed.appName}-${service.name}:bootstrap`;
        await mkdir(serviceRoot, { recursive: true });
        await Promise.all([
          writeFile(
            resolve(serviceRoot, 'deployment.yaml'),
            deploymentYaml({
              appName: parsed.appName,
              serviceName: service.name,
              namespace,
              environment: parsed.environment,
              image,
            }),
          ),
          writeFile(
            resolve(serviceRoot, 'service.yaml'),
            serviceYaml(parsed.appName, service.name, namespace),
          ),
          writeFile(
            resolve(serviceRoot, 'runtime-secret.yaml'),
            runtimeSecretYaml(parsed.appName, service.name, namespace),
          ),
          writeFile(
            resolve(serviceRoot, 'kustomization.yaml'),
            `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - deployment.yaml\n  - service.yaml\n  - runtime-secret.yaml\n${
              publicServices.includes(service) ? '  - public-route.yaml\n' : ''
            }`,
          ),
          ...(publicServices.includes(service)
            ? [
                writeFile(
                  resolve(serviceRoot, 'public-route.yaml'),
                  publicRouteYaml(parsed.appName, service.name, namespace),
                ),
              ]
            : []),
        ]);
        resources.push(`  - ${serviceRelativePath}`);
        imageUpdateFiles.push(
          `${appRelativePath}/${serviceRelativePath}/deployment.yaml`,
        );
      }

      await Promise.all([
        writeFile(
          resolve(appRoot, 'kustomization.yaml'),
          `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n${resources.join(
            '\n',
          )}\n`,
        ),
        writeFile(
          resolve(appRoot, 'README.md'),
          `# GitOps state for ${
            parsed.appName
          }\n\nThis directory is the only path owned by **${
            parsed.appName
          }** in the shared GitOps repository. All services deploy to \`${namespace}\`.\n\nPublic HTTP routes (available after Argo CD sync):\n${
            publicServices.length
              ? publicServices
                  .map(
                    service =>
                      `- ${publicBaseUrl}/apps/${parsed.appName}/${service.name}/health`,
                  )
                  .join('\n')
              : '- None; all services are internal.'
          }\n\nThe generated \`:bootstrap\` image references are reservations, not proof that images exist. Do not create or enable the Argo CD Application until every service image has been built and pushed. K04 then changes only \`spec.template.spec.containers[0].image\` in the matching service's \`deployment.yaml\` to its immutable source-SHA image.\n\nExpected initial images:\n${parsed.services
            .map(
              service =>
                `- \`docker.io/${dockerHubAccount}/${parsed.appName}-${service.name}:<source-sha>\``,
            )
            .join('\n')}\n`,
        ),
      ]);

      ctx.output('gitopsPath', appRelativePath);
      ctx.output('namespace', namespace);
      ctx.output('imageUpdateFiles', imageUpdateFiles);
      ctx.output('initialImagesReady', false);
      ctx.output(
        'publicUrls',
        publicServices.length
          ? publicServices
              .map(
                service =>
                  `${publicBaseUrl}/apps/${parsed.appName}/${service.name}/health`,
              )
              .join(', ')
          : 'No public services selected',
      );
      ctx.logger.info('Rendered shared GitOps app path', {
        taskId: ctx.task.id,
        appName: parsed.appName,
        gitopsPath: appRelativePath,
        namespace,
        services: parsed.services.map(service => service.name),
      });
    },
  });
}
