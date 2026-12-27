# Daymark · A Keir Demo

Daymark demonstrates [Keir](https://github.com/rore/keir-core) in a working application: describe a rule, check examples, then run the approved extension through the host's own services. A small task app supplies the example domain—a completed task can trigger a follow-up.

**[Follow the screenshot walkthrough](docs/customization-walkthrough.md)** to see it without installing anything.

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

To create customizations you also need two things. `npm ci` installs the Keir authoring SDK, including the compiler and the assistant's pinned instructions.

**1. Java 21.** The Keir compiler needs it.

**2. An AI provider key**, from OpenAI or Anthropic. In Daymark, open **Customizations** → **New customization** → **Configure**. The provider may charge you, and you can set a spending limit. [More about AI setup](docs/ai-authoring.md#configure-a-provider)

Now [follow the walkthrough](docs/customization-walkthrough.md) in your own copy.

The installed SDK supplies the preparation packet by default. If you set `KEIR_PREPARATION_PACKET` to another folder, Daymark requires the same pinned edition-3 files. An invalid override disables new authoring; tasks and existing customizations remain available.

## How it works

A business request becomes a Keir extension, using only the capabilities Daymark exposes. The assistant clarifies the request and writes the extension. Keir's compiler checks it. You review the examples, approve that exact version and separately turn it on. Daymark then runs the compiled extension when its trigger occurs, with no further AI request.

**Daymark** owns the data, permissions, services, saved checks and activation. **Keir** supplies the language, compiler and runtime. The assistant can't approve or activate its own proposal.

## More

- [All Daymark documentation](docs/README.md)
- [Keir release packages](docs/package-provenance.md)
- [Keir](https://github.com/rore/keir-core): the language, compiler and runtime
- [Contributing](CONTRIBUTING.md)

Licensed under the [Apache License 2.0](LICENSE).
