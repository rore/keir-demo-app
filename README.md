# Daymark: a Keir demo

Daymark is a small task app where you can add your own rules by asking for them. For example: "when I complete a task tagged ready, create a follow-up".

It shows what [Keir](https://github.com/rore/keir-core) can do inside a real app. An AI assistant writes the rule, Keir checks it, you approve it, and the app runs it.

**[See it with screenshots](docs/customization-walkthrough.md)**, no installation needed.

## Run locally

You need [Node.js](https://nodejs.org) 24.14.1.

```sh
git clone https://github.com/rore/keir-demo-app.git
cd keir-demo-app
npm ci
npm run build
npm start
```

Open the address it prints, usually `http://127.0.0.1:3000`, and choose **Maya**. You can add and complete tasks right away.

Maya, Leo and Sam are made-up people. Signing in is just picking one, so don't use Daymark for real data.

## Turn on the AI assistant

To create your own rules you also need three things.

**1. Java 21.** Keir uses it to check rules.

**2. The Keir repository, at one fixed version.** It contains the instructions the assistant needs. Get it once, next to the `keir-demo-app` folder:

```sh
git -c core.autocrlf=false clone https://github.com/rore/keir-core.git ../keir-core-authoring
git -C ../keir-core-authoring checkout 8ec7fb335b915a66ceca0795ac24d89aa5407851
```

Then start Daymark with them:

```sh
KEIR_PREPARATION_PACKET=../keir-core-authoring npm start
```

In PowerShell, run `$env:KEIR_PREPARATION_PACKET = "../keir-core-authoring"` first, then `npm start`.

Use this exact version. If the files Daymark needs are different, the assistant is switched off. Tasks and existing rules still work.

**3. An AI provider key**, from OpenAI or Anthropic. In Daymark, open **Customizations** → **New customization** → **Configure**. The provider may charge you, and you can set a spending limit. [More about AI setup](docs/ai-authoring.md#configure-a-provider)

Now [make your first rule](docs/customization-walkthrough.md).

## More

- [All Daymark documentation](docs/README.md)
- [How Keir works](https://github.com/rore/keir-core/blob/main/docs/guided-tour.md)
- [Contributing](CONTRIBUTING.md)

Licensed under the [Apache License 2.0](LICENSE).
