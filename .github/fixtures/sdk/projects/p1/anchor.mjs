// Node looks for packages from the file that imports them, so this import resolves as this project.
export const load = (spec) => import(spec);
