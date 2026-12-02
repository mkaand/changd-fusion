import { buildMetadata } from "./build-metadata";

export function VersionStamp() {
  if (!buildMetadata.version) return null;
  return <small className="fusion-version-stamp" aria-label={"Changd Fusion version " + buildMetadata.version}>
    v{buildMetadata.version}
  </small>;
}
