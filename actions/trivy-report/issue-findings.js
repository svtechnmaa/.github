function issueFindings(report, meta, sourceCommit) {
  const exception = meta.exception_details?.vulnerabilities;
  if (meta.allow_vulnerabilities !== true || exception?.status !== 'active') return [];

  return (report.Results || []).flatMap((result) => {
    const packages = new Map((Array.isArray(result.Packages) ? result.Packages : [])
      .filter((pkg) => pkg?.ID).map((pkg) => [pkg.ID, pkg]));
    return (result.Vulnerabilities || []).flatMap((finding) => {
      const { VulnerabilityID: advisory, PkgName: name, PkgID } = finding;
      if (!advisory || !name) return [];

      const pkg = packages.get(PkgID);
      const purl = finding.PkgIdentifier?.PURL || pkg?.Identifier?.PURL || '';
      const packageKey = purl.match(/^pkg:([^?#@]+)/)?.[1] || `${result.Type || 'unknown'}/${name}`;
      const target = result.Target || meta.target || '';
      const locations = meta.kind === 'filesystem' && result.Target
        ? (pkg?.Locations || []).filter(({ StartLine }) => Number.isSafeInteger(StartLine) && StartLine > 0)
          .map(({ StartLine, EndLine }) => ({
            file: result.Target.replace(/^(?:\.\/)?\.trivy-scope\//, ''),
            start: StartLine,
            end: Number.isSafeInteger(EndLine) && EndLine >= StartLine ? EndLine : StartLine,
          }))
        : [];
      return [{
        advisory, name, packageKey, target, locations, commit: meta.commit_id,
        ...(locations.length && sourceCommit ? { sourceCommit } : {}),
        scanType: meta.kind,
        severity: finding.Severity,
        installed: finding.InstalledVersion,
        fixed: finding.FixedVersion,
        reason: exception.description,
      }];
    });
  });
}

module.exports = { issueFindings };
