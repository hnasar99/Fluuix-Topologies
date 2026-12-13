// Devnet and preprod test keys. Generated for this hackathon, never funded on a
// public network before they were written here, and worth nothing. They are
// not secrets of a real account. The deployer mnemonic stays in the environment.

export type DemoWallet = {
  id: string;
  name: string;
  words: string;
};

export const DEMO_WALLETS: DemoWallet[] = [
  {
    id: "andes",
    name: "Andes Granos",
    words:
      "noble scare planet parent upper fuel load hard quiz pact gorilla clog vendor daring pretty various auction hat scan joke tiger company tornado evolve",
  },
  {
    id: "sur",
    name: "Sur Textil",
    words:
      "truck call business hood home desk craft enemy ordinary gown mule farm bitter abandon truly sunny advance play object gate owner gap lyrics web",
  },
  {
    id: "pampeana",
    name: "Pampeana Logística",
    words:
      "virus female excite dolphin surface below stereo eye garage try pelican buzz wool lizard drip jump tissue mammal mad beyond intact frozen poem session",
  },
  {
    id: "litoral",
    name: "Litoral Aceites",
    words:
      "divorce denial bleak raven cricket stool hospital argue party insane ozone aspect click buyer shrimp consider drift card attitude sort beyond toss income fox",
  },
  {
    id: "cuyo",
    name: "Cuyo Vidrio",
    words:
      "field place regular that swallow viable nothing describe assault retreat chuckle giggle harbor profit salon grant shift rough knock club disorder father narrow cross",
  },
];
