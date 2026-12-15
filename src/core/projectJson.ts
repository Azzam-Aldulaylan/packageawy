export class ProjectJsonError extends SyntaxError {
  constructor(readonly file: 'manifest' | 'npm-lockfile', cause: SyntaxError) {
    super(cause.message, { cause });
  }
}

export function parseProjectJson(contents: string, file: ProjectJsonError['file']): unknown {
  try {
    return JSON.parse(contents);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new ProjectJsonError(file, cause);
  }
}
