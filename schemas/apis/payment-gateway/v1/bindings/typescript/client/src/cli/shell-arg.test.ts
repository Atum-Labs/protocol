// A value printed into a command for the person to run: one argument when a shell reads it back,
// whatever it holds, and nothing that runs a second command or moves the cursor.
import { execFileSync } from 'child_process';
import { chosenGateway, gatewayFlag, gatewayLeftOutNote, shellArg } from './shell-arg';

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

describe('shellArg', () => {
  it.each([
    'plain-id_1.json',
    'my id.json',
    "it's",
    'qr_1; touch pwned #',
    '$(touch pwned)',
    '`touch pwned`',
    'line\nbreak',
    'erase\u001b[2Jscreen',
    "quote ' and bell \u0007",
    'next line \u0085 here',
    'back\\slash\u0001',
    '\u001bf0',
  ])('reads %j back as the same single argument in bash', (value) => {
    const printed = shellArg(value);

    expect(CONTROL.test(printed)).toBe(false);
    const argv = execFileSync('bash', ['-c', `printf '%s\\0' ${printed}`]).toString('utf8');
    expect(argv).toBe(`${value}\0`);
  });

  it('leaves a plain value as it is', () => {
    expect(shellArg('did:web:devnet.atum.network')).toBe('did:web:devnet.atum.network');
  });
});

describe('the gateway a printed command names', () => {
  const resolved = 'https://gateway.example';

  it('is the resolved URL when --gateway or GATEWAY_URL chose it', () => {
    expect(chosenGateway('https://flag.example', resolved, {})).toBe(resolved);
    expect(chosenGateway(undefined, resolved, { GATEWAY_URL: resolved })).toBe(resolved);
  });

  it('is left out for the built-in default', () => {
    expect(chosenGateway(undefined, resolved, {})).toBeUndefined();
    expect(gatewayFlag(undefined)).toBe('');
  });

  it('is left out, with a note saying why, when the URL holds a login or a query', () => {
    const withLogin = 'https://ops:s3cret@gateway.example:8443/v1';
    const withQuery = 'https://gateway.example/v1?token=t0k';

    // Neither a placeholder that could not reach the gateway, nor the secret itself.
    expect(chosenGateway(undefined, withLogin, { GATEWAY_URL: withLogin })).toBeUndefined();
    expect(chosenGateway(withQuery, withQuery, {})).toBeUndefined();
    expect(gatewayLeftOutNote(undefined, withLogin, { GATEWAY_URL: withLogin })).toContain(
      'run them with the same GATEWAY_URL as this run',
    );
    expect(gatewayLeftOutNote(withQuery, withQuery, {})).toContain('the same --gateway');
    expect(gatewayLeftOutNote('https://gateway.example', 'https://gateway.example', {})).toBe(
      undefined,
    );
  });

  it('is quoted for the shell', () => {
    expect(gatewayFlag('http://host:8080/a b')).toBe(" --gateway 'http://host:8080/a b'");
  });
});
