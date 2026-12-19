import type { Project } from './types';

// update-url controls replacement of the entire config, not refresh of its node
// providers. A new export must not hand that control back to the imported source.
// Clean a copy for both serialization and round-trip metadata, never the project.
export function withoutInheritedUpdateUrl(project: Project): Project {
  const isUpdateUrl = (key: string) => key.trim().toLowerCase() === 'update-url';
  const sr = project.settings.shadowrocket;
  const overrides = Object.entries(sr?.generalOverrides ?? {});
  const pass = project.passthrough.shadowrocket;
  let result = project;
  if (overrides.some(([key]) => isUpdateUrl(key))) {
    const generalOverrides = Object.fromEntries(overrides.filter(([key]) => !isUpdateUrl(key)));
    result = {
      ...result,
      settings: { ...project.settings, shadowrocket: { ...sr, generalOverrides } },
    };
  }
  if (pass?.general?.some(item => isUpdateUrl(item.key))) {
    const general = pass.general.filter(item => !isUpdateUrl(item.key));
    result = {
      ...result,
      passthrough: { ...project.passthrough, shadowrocket: { ...pass, general } },
    };
  }
  return result;
}
