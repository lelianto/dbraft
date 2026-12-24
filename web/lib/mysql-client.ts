/**
 * Arguments for every mysql/mariadb client run. The client must never send host files to a database, and dump
 * contents are untrusted: binary mode ignores client commands such as \! and source, but keeps DELIMITER.
 * --defaults-file has to stay the first argument.
 */
export function mysqlClientArgs(configPath: string, ...args: string[]) {
  return [`--defaults-file=${configPath}`, "--local-infile=0", "--binary-mode", ...args];
}
