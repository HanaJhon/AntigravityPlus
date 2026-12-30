const fs = require('node:fs');
const path = require('node:path');
const rceditModule = require('rcedit');
const rcedit = rceditModule.rcedit || rceditModule.default || rceditModule;

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const packageJson = JSON.parse(fs.readFileSync(path.join(context.packager.projectDir, 'package.json'), 'utf8'));
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  await rcedit(exePath, {
    icon: path.join(context.packager.projectDir, 'assets', 'icon.ico'),
    'version-string': {
      ProductName: context.packager.appInfo.productName,
      FileDescription: context.packager.appInfo.productName,
      CompanyName: context.packager.appInfo.productName,
      LegalCopyright: packageJson.author || context.packager.appInfo.productName,
      OriginalFilename: `${context.packager.appInfo.productFilename}.exe`,
      InternalName: context.packager.appInfo.productFilename,
    },
    'file-version': packageJson.version,
    'product-version': packageJson.version,
  });
};
