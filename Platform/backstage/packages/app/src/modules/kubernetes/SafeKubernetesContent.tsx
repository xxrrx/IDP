import { useEntity } from '@backstage/plugin-catalog-react';
import {
  Cluster,
  DetectedErrorsContext,
  ErrorPanel,
  ErrorReporting,
  useKubernetesObjects,
} from '@backstage/plugin-kubernetes-react';
import { detectErrors } from '@backstage/plugin-kubernetes-common';
import { EmptyState, Progress } from '@backstage/core-components';
import { Box, Button, Grid, Typography } from '@material-ui/core';

const isPermissionFailure = (error: string) =>
  /(?:^|\D)(?:401|403)(?:\D|$)|unauthori[sz]ed|forbidden|permission/i.test(error);

export function SafeKubernetesContent() {
  const { entity } = useEntity();
  const annotations = entity.metadata.annotations ?? {};
  if (
    !annotations['backstage.io/kubernetes-namespace'] ||
    !annotations['backstage.io/kubernetes-label-selector']
  ) {
    return (
      <EmptyState
        missing="data"
        title="Kubernetes status is not configured"
        description="This catalog entry has no Kubernetes namespace or workload selector. Add both annotations to catalog-info.yaml to show namespace-scoped deployment status."
      />
    );
  }

  return <KubernetesResources entity={entity} />;
}

function KubernetesResources({ entity }: { entity: ReturnType<typeof useEntity>['entity'] }) {
  const { kubernetesObjects, error } = useKubernetesObjects(entity);

  if (error) {
    const permissionFailure = isPermissionFailure(error);
    return (
      <Box role="alert" padding={3}>
        <Typography variant="h5" gutterBottom>
          {permissionFailure
            ? 'Permission required for deployment status'
            : 'Deployment status is temporarily unavailable'}
        </Typography>
        <Typography paragraph>
          {permissionFailure
            ? 'Ask a portal administrator to grant Kubernetes read access for this component.'
            : 'Reload this page to retry. If the problem continues, contact the platform team with the component name and current time.'}
        </Typography>
        <Button variant="contained" color="primary" onClick={() => window.location.reload()}>
          Reload status
        </Button>
      </Box>
    );
  }

  if (!kubernetesObjects) return <Progress />;

  const detectedErrors = detectErrors(kubernetesObjects);
  const clusters = kubernetesObjects.items.map(item => item.cluster);
  const clustersWithErrors = kubernetesObjects.items.filter(
    item => item.errors.length > 0,
  );

  if (kubernetesObjects.items.length === 0) {
    return (
      <EmptyState
        missing="data"
        title="No Kubernetes resources"
        description={`No resources on any known clusters for ${entity.metadata.name}`}
      />
    );
  }

  return (
    <DetectedErrorsContext.Provider value={[...detectedErrors.values()].flat()}>
      <Grid container spacing={3} direction="column">
        {clustersWithErrors.length > 0 && (
          <Grid item>
            <ErrorPanel
              entityName={entity.metadata.name}
              clustersWithErrors={clustersWithErrors}
            />
          </Grid>
        )}
        <Grid item>
          <ErrorReporting detectedErrors={detectedErrors} clusters={clusters} />
        </Grid>
        <Grid item>
          <Typography variant="h3">Your Clusters</Typography>
        </Grid>
        {kubernetesObjects.items.map(item => {
          const podsWithErrors = new Set(
            detectedErrors
              .get(item.cluster.name)
              ?.filter(error => error.sourceRef.kind === 'Pod')
              .map(error => error.sourceRef.name),
          );
          return (
            <Grid item xs={12} key={item.cluster.name}>
              <Cluster clusterObjects={item} podsWithErrors={podsWithErrors} />
            </Grid>
          );
        })}
      </Grid>
    </DetectedErrorsContext.Provider>
  );
}
