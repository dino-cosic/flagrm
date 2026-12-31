# Flag removal patterns

The flag is always ON: keep the ON path, delete the OFF path.

## C# / .NET

**Fall-through return.** The code after an `if` that returns is the OFF path.

```csharp
// before
if (await _featureManager.IsEnabledAsync(FeatureFlags.NewCheckout))
    return await PlaceOrderAsync(cart);
return PlaceOrderLegacy(cart);
// after
return await PlaceOrderAsync(cart);
```

**Negated guard.** The block only runs when OFF: delete it.

```csharp
if (!await checkoutFeatures.IsNewCheckoutEnabledAsync()) { return Legacy(); }  // delete
```

**Wrapper.** `Task<bool> IsNewCheckoutEnabledAsync()` is the flag under another
name: record it with `--kind wrapper`, replace each call with `true`, then
delete the member, its interface member, the interface and class when nothing
is left, and their DI registration. Test mocks of it (`Setup(x => x.IsNewCheckoutEnabledAsync())`) go too.

**DI toggle.** Keep the ON registration.

```csharp
// before
if (config.GetValue<bool>("FeatureManagement:NewPayments"))
    services.AddScoped<IPaymentService, NewPaymentService>();
else
    services.AddScoped<IPaymentService, LegacyPaymentService>();
// after
services.AddScoped<IPaymentService, NewPaymentService>();
```

**Switch.** `flag switch { true => A(), false => B() }` → `A()`.

**Middleware.** `app.UseWhen(ctx => flag, b => b.UseMiddleware<M>())` →
`app.UseMiddleware<M>()` at the same position in the pipeline.

**`[FeatureGate]`.** Remove the attribute. If another action only served the
disabled case (404, redirect), delete it too.

**Config.** Remove the key from `appsettings*.json` in every environment, and a
`FeatureManagement` section left empty. Keys outside the repo (Key Vault, App
Service settings, Helm values) go in your report as follow-ups.

## Angular / TypeScript

**Templates.** `@if (newCheckout()) { A } @else { B }` → `A`. An element with
`*ngIf="!newCheckout()"` is deleted; `*ngIf="newCheckout()"` loses the directive
(an `<ng-container>` left with no directive is unwrapped). A binding such as
`[disabled]="!newCheckout()"` is `false` when ON: remove it.

**Signals and Observables.** `newCheckout = this.flags.watch(FLAGS.newCheckout)`
is a wrapper: remove the field and every read. `flag$ | async` and
`toSignal(getFlag$())` are the same: remove the stream, `AsyncPipe` and `NgIf`
when the template no longer needs them.

**Standalone imports.** Remove `imports: [...]` entries (components, `NgIf`,
`AsyncPipe`) the template no longer uses.

**Routes.** A route guarded with `canMatch: [() => !isEnabled(...)]` only
served the OFF case: delete it. A positive guard loses the guard.

**Tests.** `spyOn(flags, 'isEnabled').withArgs(FLAGS.newCheckout).and.returnValue(true)`
is setup: delete it and keep the test. A test returning `false`, or calling
`flags.override(FLAGS.newCheckout, false)`, tests the OFF path: delete it.
`TestBed` providers only the OFF path needed go too.

## React / Node

**Render.** `{newCheckout ? <New/> : <Old/>}` → `<New />`; `{!newCheckout && <Old/>}` is deleted.

**Custom hook.** `useNewCheckout()` is a wrapper: record it, replace each call with `true`, delete the hook.
Hooks must stay unconditional: move a hook out of the OFF branch only by deleting it, never reorder the rest.

**Flag object.** `const { newCheckout, darkMode } = useFlags()` keeps `darkMode`; drop the call once nothing is left.

**Lazy import.** `const Old = lazy(() => import("./Old"))` goes with its `<Suspense>` and the file.

**Prop.** `<Cart express={newCheckout}/>`: simplify `Cart`, then remove the prop when every use passed the flag.

**Tests.** Drop the flag from mocked hooks and providers (`{ newCheckout: true }`); delete the tests that set it `false`.

## Go

**Early return.** `if enabled { return v2() }` followed by the OFF code: keep
`return v2()` and delete everything after it, then imports only it used.

**`value, err :=`.** `enabled, err := client.BooleanValue(ctx, flag, false, ec)`
goes together with its `if err != nil` block. Drop `err` from the signature only
if nothing else returns one.

**Struct field and methods.** Remove the field from the struct and every literal.
A wrapper method may be in an interface: remove it there, on each
implementation and on the mocks.

**Table test.** Delete the OFF row and the `enabled` column, keep the ON rows.

## Java / Spring

**`@ConditionalOnProperty`, `@ConditionalOnBooleanProperty`.** The ON bean
(`havingValue` true, or none) stays without the annotation; delete the OFF
bean and its tests.

**`@Value`.** Delete the field or constructor parameter, keep the ON path where
it was read, and drop the matching argument wherever the class is built.

**Enum constant.** Delete it once nothing passes it, and the enum if left empty.

**Config.** Remove the key from every `application*`/`bootstrap*` profile, `.env`
and compose files (`FEATURES_NEWCHECKOUT`), `${features.…}` placeholders and
test `properties`; search Dockerfiles yourself. Mockito stubs of the flag go too.

## Python

**Early return.** As in C#: `if flags.is_enabled("new-checkout"): return new()`
keeps `return new()`; delete the lines after the `if`.

**Decorator gate.** `@flag_required("new-checkout")` (or `@waffle_flag(...)`):
remove the decorator; a view that only served the OFF case goes too.

**Property or function.** `def new_checkout_on(self): return ...` is the flag:
record it, replace each read with `True`, delete it.

**Template.** `{% if %}` or `{% flag "new-checkout" %}` keeps the ON block.

**Tests.** `parametrize("enabled", [True, False])` loses the `False` row;
`mock.patch` of the flag goes, and so does a test that patched it to `False`.

## Any stack

**Flag passed as a parameter.**

```ts
// before
function price(cart: Cart, useEngine: boolean) { return useEngine ? engine(cart) : legacy(cart); }
price(cart, flags.isEnabled('NewCheckout'));
// after
function price(cart: Cart) { return engine(cart); }
price(cart);
```

Pass `true` first, simplify, then remove the parameter only when every caller
passes `true`. A caller that passes something else keeps it.

**Stored in a field or local.** `const useNew = isEnabled(...)` is a wrapper:
record it, replace each read with `true`, then delete it.

**Two flags.** `if (flagA && flagB)` → `if (flagB)` when removing `flagA`.
Never remove or change the other flag.
