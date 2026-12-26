import { isAbsolute, relative, resolve } from "node:path";

/** A path relative to the working directory when it is inside it, so output does not carry local home paths. */
export function displayPath(path: string): string {
  const relativePath = relative(process.cwd(), resolve(path));
  return relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath) ? relativePath : resolve(path);
}
