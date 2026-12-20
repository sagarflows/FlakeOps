const endpoint = 'https://sonarcloud.io/api/qualitygates/project_status';

export async function sonarGate({ analysisId, token, request = fetch }) {
  if (typeof analysisId !== 'string' || !analysisId.trim() || typeof token !== 'string' || !token.trim()) {
    return { status: 'pending', reason: 'Configure both a SonarQube Cloud analysis ID and SONAR_TOKEN.' };
  }
  const id = analysisId.trim();
  const pending = reason => ({ status: 'pending', analysisId: id, reason });
  try {
    const url = new URL(endpoint);
    url.searchParams.set('analysisId', id);
    const response = await request(url, {
      headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return pending(`SonarQube Cloud returned HTTP ${response.status}.`);
    const { projectStatus } = await response.json();
    const status = projectStatus?.status;
    if (status === 'OK') return { status: 'passed', analysisId: id, sonarStatus: status };
    if (status === 'ERROR' || status === 'WARN') return { status: 'failed', analysisId: id, sonarStatus: status };
    return pending(status === 'NONE' ? 'No quality gate is associated with this analysis.' : 'Unrecognized quality gate response.');
  } catch {
    return pending('SonarQube Cloud quality gate could not be retrieved.');
  }
}
