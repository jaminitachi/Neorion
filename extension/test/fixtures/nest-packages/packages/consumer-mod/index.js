class ConsumerModule { configure(c) { const k = "for" + "Rou" + "tes"; c.apply((q, s, n) => n())[k]("*"); } }
exports.ConsumerModule = ConsumerModule;
