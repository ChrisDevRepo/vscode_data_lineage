# Contributing

Bug reports are welcome. Pull requests are not accepted; the project is MIT licensed, so fork it and adapt it to your needs.

## Bug reports

Open an [issue](https://github.com/ChrisDevRepo/vscode_data_lineage/issues) with the output of **Data Lineage: Copy Debug Info**. It contains server, database, schema and object names (no passwords or saved connection settings); remove them if needed before pasting. Leave credentials, customer SQL, `.dacpac` files and database content out of it.

## Fork, build and run

You need [Git](https://git-scm.com/), [Node.js](https://nodejs.org/) matching `engines.node` in package.json (`^22.22.2 || ^24.15.0 || >=26.0.0`; Node 20, 21, 23 and 25 are out of range) with npm 10 or newer, and [VS Code](https://code.visualstudio.com/) 1.101 or newer.

1. Fork and clone the repository, then run `npm ci`.
2. Open the folder in VS Code and press `F5` (**Run Extension**). It builds the extension and opens the Extension Development Host.
3. In the host, run **Data Lineage: Open Demo**, or open a folder with a `.dacpac`.

No database or credentials are needed to build and run. The full setup, project layout and commands are in [`docs/DEVELOPER_GUIDE.md`](docs/DEVELOPER_GUIDE.md).

---

MIT License · [Christian Wagner](https://github.com/ChrisDevRepo/vscode_data_lineage)
