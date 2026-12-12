/**
 * `mqtt-packet`, declared by its specifier alone.
 *
 * Since 10.0.0 the driver ships declarations (`types/index.d.ts`), but they describe the package root, while the
 * build resolves the specifier to the driver's `parser.js` (`build-steps.mjs`, fact 3), whose namespace holds the
 * `Parser` class as `default` and no named `parser`. The session therefore types the loaded module itself, by the
 * shape it reads (`newParser` in `session.ts`), so this package's typecheck depends on no other package's declaration
 * and on none of Studio's. A shorthand declaration types the module as `any`, and two packages may each state one
 * without a duplicate identifier.
 */
declare module "mqtt-packet";
