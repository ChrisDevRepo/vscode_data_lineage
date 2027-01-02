/**
 * SQL Server system metadata (suppressed schemas, databases and compatibility views): one source
 * of truth for objects excluded from lineage graphs, keeping the parser and model builder aligned.
 *
 * @packageDocumentation
 */

/** System schemas, whose objects are never lineage nodes, in any database. */
export const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(['sys', 'information_schema']);

/**
 * System databases, whose objects are never lineage nodes. Only the database part of a three- or
 * four-part name names one: a user schema may be called `model`.
 */
export const SYSTEM_DATABASES: ReadonlySet<string> = new Set(['master', 'model', 'msdb', 'tempdb']);

/** The compatibility views of SQL Server, which `dbo` also reaches, as in `dbo.sysobjects`. */
export const COMPATIBILITY_VIEWS: ReadonlySet<string> = new Set(('sysaltfiles syscacheobjects syscharsets syscolumns '
  + 'syscomments sysconfigures sysconstraints syscurconfigs sysdatabases sysdepends sysdevices sysfilegroups '
  + 'sysfiles sysforeignkeys sysfulltextcatalogs sysindexes sysindexkeys syslanguages syslockinfo syslogins '
  + 'sysmembers sysmessages sysobjects sysoledbusers sysopentapes sysperfinfo syspermissions sysprocesses '
  + 'sysprotects sysreferences sysremotelogins sysservers systypes sysusers').split(' '));
