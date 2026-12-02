export class UserProfile {
  constructor(id, tier = "standard") {
    this.id = id;
    this.tier = tier; // "standard" | "vip"
  }
  isVip() {
    return this.tier === "vip";
  }
}
