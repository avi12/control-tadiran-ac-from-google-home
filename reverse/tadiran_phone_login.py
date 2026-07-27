#!/usr/bin/env python3
"""
tadiran_phone_login.py - log into the MyTadiran Cognito pool via its passwordless
PHONE flow (CUSTOM_AUTH = SMS code), as an alternative to Google sign-in. If your
account is reachable by phone, this yields a token to the SAME account (and devices)
with no rooting / no Google replication.

Two steps (works even through the `!` runner; no interactive prompt needed):

  python reverse/tadiran_phone_login.py start +9725XXXXXXXX   # your phone in E.164; triggers an SMS code
  python reverse/tadiran_phone_login.py code 123456           # the code you received

On success it caches the refresh token to reverse/refresh_token.txt and prints who
you logged in as. Then run reverse/tadiran_appsync.py to introspect + list devices.

Cognito user pool eu-west-1_WG1VW4YTe, client 312eed498hlvku8pdup0lvfpir (no secret).
"""
import base64, json, os, sys, urllib.request, urllib.error

REGION = "eu-west-1"
CLIENT_ID = "312eed498hlvku8pdup0lvfpir"
COG = f"https://cognito-idp.{REGION}.amazonaws.com/"
HERE = os.path.dirname(os.path.abspath(__file__))
SESS = os.path.join(HERE, "phone_session.json")


def cog(target, payload):
    req = urllib.request.Request(
        COG, data=json.dumps(payload).encode(),
        headers={"content-type": "application/x-amz-json-1.1",
                 "x-amz-target": f"AWSCognitoIdentityProviderService.{target}"})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=30).read())
    except urllib.error.HTTPError as e:
        sys.exit(f"{target} failed: HTTP {e.code} {e.read().decode()}")


def jwt_claims(tok):
    p = tok.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))


def start(phone):
    r = cog("InitiateAuth", {"AuthFlow": "CUSTOM_AUTH", "ClientId": CLIENT_ID,
                             "AuthParameters": {"USERNAME": phone}})
    if "Session" not in r:
        sys.exit(f"No challenge returned: {json.dumps(r)[:300]}")
    json.dump({"session": r["Session"], "username": r["ChallengeParameters"].get("USERNAME", phone),
               "phone": phone}, open(SESS, "w"))
    print(f"Challenge issued ({r.get('ChallengeName')}). Check your SMS, then run:")
    print("  python reverse/tadiran_phone_login.py code <SMS_CODE>")


def code(c):
    if not os.path.exists(SESS):
        sys.exit("Run the 'start <phone>' step first.")
    s = json.load(open(SESS))
    r = cog("RespondToAuthChallenge", {
        "ChallengeName": "CUSTOM_CHALLENGE", "ClientId": CLIENT_ID, "Session": s["session"],
        "ChallengeResponses": {"USERNAME": s["username"], "ANSWER": c}})
    if "AuthenticationResult" not in r:
        if "Session" in r:  # wrong code -> Cognito lets you retry; refresh the session
            s["session"] = r["Session"]; json.dump(s, open(SESS, "w"))
            sys.exit(f"Code rejected ({r.get('ChallengeName')}). Try again: code <SMS_CODE>")
        sys.exit(f"Login failed: {json.dumps(r)[:300]}")
    res = r["AuthenticationResult"]
    json.dump(res, open(os.path.join(HERE, "tadiran_tokens.json"), "w"))
    open(os.path.join(HERE, "refresh_token.txt"), "w").write(res["RefreshToken"])
    cl = jwt_claims(res["IdToken"])
    print("Login OK. Logged in as:")
    for k in ("sub", "email", "phone_number", "cognito:username", "name"):
        if k in cl:
            print(f"   {k}: {cl[k]}")
    print("\nrefresh token cached -> reverse/refresh_token.txt")
    print("Next: python reverse/tadiran_appsync.py   (introspect + check your devices)")


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "start":
        start(sys.argv[2])
    elif len(sys.argv) >= 3 and sys.argv[1] == "code":
        code(sys.argv[2])
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
