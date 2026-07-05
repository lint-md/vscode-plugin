// eslint-disable-next-line @typescript-eslint/no-require-imports
const MochaClass = require('mocha') || require('mocha/lib/mocha');

const config: any = {
	ui: 'bdd',
	useColors: true,
	timeout: 100000
};

MochaClass.configure(config);

module.exports = MochaClass;
