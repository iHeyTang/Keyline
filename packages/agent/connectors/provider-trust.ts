export interface ProviderPin {
  id: string;
  slug: string;
  digest: string;
  sha256: string;
  filename: string;
  retainInstallation?: true;
}
export const providerPins: readonly ProviderPin[] = [
  {
    "id": "github",
    "slug": "keyline-github",
    "filename": "keyline-github.kplugin",
    "sha256": "4301db673322ec17923264bf0ac937d528d029d4a420f80391eac1987c66a7ba",
    "digest": "625b0b21a52be34ac1c8aa99dd65c64aea7896af328d10f051fa83ef4e3577f2"
  },
  {
    "id": "feishu",
    "slug": "keyline-feishu",
    "filename": "keyline-feishu.kplugin",
    "sha256": "51f548989872d3509dcfb5dd9e7d066cdfba8c31cddd9fcf3376b2edeae2a11e",
    "digest": "5a11bf23ef1e66d2a1a0c669717f49801cfae2a7eb0b2c62d726526e87570259"
  },
  {
    "id": "wechat",
    "slug": "keyline-wechat",
    "filename": "keyline-wechat.kplugin",
    "sha256": "a8fd4898cfb0dee78ba898396bb62f197620603600edc397c1f44537299813b9",
    "digest": "28754a02ab889835120f1657327f0a4a2a703341737ec80eee6aadc2ae54e36b"
  },
  {
    "id": "wecom",
    "slug": "keyline-wecom",
    "filename": "keyline-wecom.kplugin",
    "sha256": "46082d43edaa89eddfc75026377cace39c81ea6c02f6afee4a21621655d0d174",
    "digest": "6ff14b972d521f3a362ad53de3c4e9bcff61e0d98886558e4073acd83b41c1c0"
  },
  {
    "id": "dingtalk",
    "slug": "keyline-dingtalk",
    "filename": "keyline-dingtalk.kplugin",
    "sha256": "363450171cd749c8973a52137b8ab476ec3327bbe22de86cb8ff92f8caeffc35",
    "digest": "c0e05e070938f1a4704e2d93be5f4e759fa2b7542e8c6459a0e1a3cacfea54c0"
  },
  {
    "id": "webhook",
    "slug": "keyline-webhook",
    "filename": "keyline-webhook.kplugin",
    "sha256": "8005ebdc48cd8b556a985fe77f3e21d99332192eca475c2761b1d63f5beb6102",
    "digest": "5b42cc56c756ee0b5d3d9614b62a8a73755f544f411a86e17e22a4d9133e33ef"
  }
];

// Reviewed releases that may keep running in existing installations only.
// New installs, automatic migrations and updates use providerPins above.
export const historicalProviderPins: readonly ProviderPin[] = [
  // DingTalk 1.0.0 before Device Flow QR poll retry window and intermediate status handling.
  {
    "id": "dingtalk",
    "slug": "keyline-dingtalk",
    "filename": "keyline-dingtalk.kplugin",
    "sha256": "6b6f5cec3d7dd8347f49950f07bdb27c20ef2439b11238ed215c802d5771a000",
    "digest": "a5fc13c68ae15dd8e590940ade753bfc15d95954a010f28fa86d64536daf1370"
  },
  // Unified `keyline-<id>` releases with engines.keyline >=0.4.0 before raising
  // the minimum host declaration to >=0.4.3.
  {
    "id": "github",
    "slug": "keyline-github",
    "filename": "keyline-github.kplugin",
    "sha256": "713348315fa286541a1d6cb590093c65ed5f3065277cfa12d68aeae18572f380",
    "digest": "00717c5a25ab3eae8872fcfa11c22d241b042984156659aedc19ddf458bb4884"
  },
  {
    "id": "feishu",
    "slug": "keyline-feishu",
    "filename": "keyline-feishu.kplugin",
    "sha256": "7a97d02cbe143ff2d3724e8a6e33c4cb9c77034d4ec02e178b6c2d5f8851dc28",
    "digest": "b8024fb365aca3ec27057756cd4be8771e6ab7c5a0586e080779c98078d8fa13"
  },
  {
    "id": "wechat",
    "slug": "keyline-wechat",
    "filename": "keyline-wechat.kplugin",
    "sha256": "f132d06bc9cd04e6e6f1b5fc7c203d6943af80b9cd086e0a52cacf6d4d229613",
    "digest": "f1a893ea8ff781ee31a6933ee635e88b8d64c847790282e0f2dd0509f27391cc"
  },
  {
    "id": "wecom",
    "slug": "keyline-wecom",
    "filename": "keyline-wecom.kplugin",
    "sha256": "02cac50e0ce06e003f75854941d92668a6db0480b7778d280da6e459ef2712c5",
    "digest": "04f9ff2ebc662e4462b5b3d0ebdd44734458bbbd0d39f8db5be03fea37cc649a"
  },
  {
    "id": "dingtalk",
    "slug": "keyline-dingtalk",
    "filename": "keyline-dingtalk.kplugin",
    "sha256": "e52e31c49b7715211ce29881bbf361bd055d0095767fd082d827c0cee7b5f244",
    "digest": "943b04faf50daa75addbcd2d6261bcf5ae72269f266b801431a8c31c1744f808"
  },
  {
    "id": "webhook",
    "slug": "keyline-webhook",
    "filename": "keyline-webhook.kplugin",
    "sha256": "00cdf836075fbd04fbadab4b50727057cfbc295fc542c14cef0957a04784ca43",
    "digest": "4c3a9eacb23df7f7cff59d167ce825d76f47d95f1c7b25090d546215e5e0f9cc"
  },
  // Pre-unification official `keyline-provider-*` releases so existing
  // installations keep running seamlessly until upgraded to `keyline-<id>`.
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "29041787d9456c0f34f5e1c078ee10e9e8d9909a0436e4ceeb90b9648149aff4",
    "digest": "dfe3714c91a86f1ee47a13794298ea4288b25f9bfbe9a7b549039f9571cdf3c0"
  },
  {
    "id": "feishu",
    "slug": "keyline-provider-feishu",
    "filename": "keyline-provider-feishu.kplugin",
    "sha256": "f7a5ba928be4f806eec688d00bad53c3d402f1ed3dc4435d3ee668e61d906dd8",
    "digest": "0526412937b977701764e11886549430648f321afb7ffc99a3ef3d8a6606427e"
  },
  {
    "id": "wechat",
    "slug": "keyline-provider-wechat",
    "filename": "keyline-provider-wechat.kplugin",
    "sha256": "386da11aba3b9b23964b392601b0c18dc80086aaa18a6f2c20041dcdb61c582e",
    "digest": "9c7904996e181929dce62f2bf6039e69c218908655d35b75ebcf91e872005531"
  },
  {
    "id": "wecom",
    "slug": "keyline-provider-wecom",
    "filename": "keyline-provider-wecom.kplugin",
    "sha256": "57fdfa49a8d17fbfd480568d0aede97bafd28635bae976c4aef6c89508b4f28a",
    "digest": "09bcf122f0abbba6397d0028d2506c117f0a94b3ad71f98d96280f0fa8d3a220"
  },
  {
    "id": "dingtalk",
    "slug": "keyline-provider-dingtalk",
    "filename": "keyline-provider-dingtalk.kplugin",
    "sha256": "63374a7074f5ac9a32e27163114ed76478d5f53f5cb5801876ff29c17cec09e8",
    "digest": "8da022091be916d1fe5d589a348ee70f15db3497d24262a5f9ca8f7fcad0086a"
  },
  {
    "id": "webhook",
    "slug": "keyline-provider-webhook",
    "filename": "keyline-provider-webhook.kplugin",
    "sha256": "9faa6236a9b0c4c19e32f67b1d961c0641177884738d73064e83291d8c40fd10",
    "digest": "373b9dfd355467f89fbb4d263dbc78b5c9af66de142a677307e7aa8f3b07d4d1"
  },
  // This locally installed edition still owns its repository maintenance rules.
  {
    id: "github",
    slug: "keyline-provider-github",
    filename: "keyline-provider-github.kplugin",
    sha256: "6717c3cacfc747c331658b8f2e7ed442ba29069c6da0de141cc99797e55a2d8c",
    digest: "970fc26784c661a6eda13b02ebe21da4d00be8ab39608bfcbcbce12400ea05cf",
    retainInstallation: true,
  },
  // GitHub 1.3.0 before the plugin supplied its maintenance policy.
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "85fd6bdd8168f3499d3bda4b3427a6717053131846018f96654ae56578c11d52",
    "digest": "0bcda309f7f977f5e646fb49a3d817b8088aa1832c77c09cf395233b862872c8"
  },
  // GitHub 1.3.0 before maintenance branch revalidation.
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "33ec3bf82e0f6264408f2261ddb4331f892a9d2539cb34df212c6e691dc0b1b1",
    "digest": "fc6a84f064092895ab8cbe73afcf0d517efc71c39535c214f0b716dce6c6bb8b"
  },
  // GitHub 1.3.0 before the maintenance branch correction. Existing grants
  // keep their version binding when the reviewed replacement is installed.
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "155a7d7ed864ec44a59d6e210a028ca298cb1800a08566ec499a538c58f640a3",
    "digest": "f69407ebee94c4f84f23c618dc0b650b9b9332858bf0dd515f03a554e1e3f364"
  },
  // GitHub 1.2.0
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "48d6888cb30edea70635f52fb43611b1cea00a3089b7b4f2d067f299065ab71d",
    "digest": "53f2dff6975e53b8688a25cd9de8cbf764c7820685e9020485e5ac26555a3c94"
  },
  // GitHub 1.1.0
  {
    "id": "github",
    "slug": "keyline-provider-github",
    "filename": "keyline-provider-github.kplugin",
    "sha256": "9697dc23d20d4b9320d391de628c5bdc90791ebf214d3af87ba9657ebdd38f2b",
    "digest": "1ee8d3958cdda5f9d5e077ee7ede387b8c0a44cd271c5b4a2a257fedd7d1880b"
  },
  {
    // GitHub 1.0.0
    id: "github",
    slug: "keyline-provider-github",
    filename: "keyline-provider-github.kplugin",
    sha256: "2caaa3de9e3e803de6c818ccafa3916f7661e8971a14860a644f85bb8f8ca4f9",
    digest: "4806c4c0a346521584d80ed1ab05a8f6cfc853f3547ee6047ee3231fd10fc997",
  },
];
