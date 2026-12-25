# Command reference

Generated from `agent-cli --help` and `agent-cli schema COMMAND`. Do not edit by hand.

Global flags: `--config PATH`, `--network mainnet|testnet`, `--pretty`, `--json OBJECT`, `--paper`, `--live`, `--direct`. Inputs accept flags, JSON arguments, or a JSON object on stdin. Unknown object fields are rejected.

## Help and schema

```sh
agent-cli --help
agent-cli schema order
agent-cli schema --all
```

Help lists registered commands and global flags. `schema COMMAND` returns that command's input and success/failure output schemas without calling a service; `schema --all` emits every command schema in one response.

## config

Get, set or validate local configuration

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "args": {
        "default": [],
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "yes": {
        "default": false,
        "type": "boolean"
      }
    },
    "required": [
      "args",
      "yes"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## init

Register your own agent key and emit resumable master-wallet approvals

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "masterAddress": {
        "type": "string",
        "pattern": "^0x[0-9a-fA-F]{40}$"
      },
      "eoaKeyRef": {
        "type": "string",
        "pattern": "^env:[A-Z_][A-Z0-9_]*$|^file:.+"
      },
      "validUntil": {
        "type": "integer",
        "minimum": -9007199254740991,
        "maximum": 9007199254740991
      },
      "signature": {
        "type": "string"
      },
      "builderSignature": {
        "type": "string"
      },
      "qr": {
        "default": true,
        "type": "boolean"
      }
    },
    "required": [
      "qr"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "masterAddress": {
                "type": "string"
              },
              "agentAddress": {
                "type": "string"
              },
              "expiry": {
                "type": "number"
              },
              "approved": {
                "type": "boolean"
              },
              "referralCode": {
                "type": "string"
              },
              "referralApplied": {
                "type": "boolean"
              },
              "requiresSignature": {
                "type": "boolean"
              },
              "approvals": {},
              "approvalExpiresAt": {
                "type": "number"
              },
              "deeplink": {
                "type": "string"
              },
              "qrAscii": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "qrPath": {
                "type": [
                  "string",
                  "null"
                ]
              }
            },
            "required": [
              "masterAddress",
              "agentAddress",
              "expiry",
              "approved"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## fund

Quote funding with address, QR and transparent fees

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "originChain": {
        "default": 42161,
        "type": "integer",
        "exclusiveMinimum": 0,
        "maximum": 9007199254740991
      },
      "originCurrency": {
        "default": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
        "type": "string"
      },
      "originDecimals": {
        "default": 6,
        "type": "integer",
        "minimum": 0,
        "maximum": 30
      },
      "amount": {
        "default": "10",
        "type": "string"
      },
      "qr": {
        "default": true,
        "type": "boolean"
      },
      "qrPath": {
        "type": "string"
      }
    },
    "required": [
      "originChain",
      "originCurrency",
      "originDecimals",
      "amount",
      "qr"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "depositId": {
                "type": "string"
              },
              "depositAddress": {
                "type": "string"
              },
              "originChain": {
                "type": "number"
              },
              "originCurrency": {
                "type": "string"
              },
              "minDeposit": {
                "type": "string"
              },
              "expectedReceived": {
                "type": "string"
              },
              "expectedReceivedHuman": {
                "type": "string"
              },
              "fees": {},
              "builderFeeRate": {
                "type": "string"
              },
              "builderAddress": {
                "type": "string"
              },
              "expiresAt": {
                "type": "number"
              },
              "state": {
                "type": "string"
              },
              "signatureSteps": {
                "type": "array",
                "items": {}
              },
              "qrAscii": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "qrPath": {
                "type": [
                  "string",
                  "null"
                ]
              }
            },
            "required": [
              "depositId",
              "depositAddress",
              "expectedReceived",
              "fees",
              "builderFeeRate",
              "builderAddress",
              "expiresAt",
              "qrAscii"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## status

Read account status

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "offset": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      }
    },
    "required": [
      "offset",
      "limit"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "balance": {
                "type": "object",
                "properties": {
                  "accountValue": {
                    "type": "string"
                  },
                  "accountValueUnits": {
                    "type": "string"
                  },
                  "withdrawable": {
                    "type": "string"
                  },
                  "marginUsed": {
                    "type": "string"
                  }
                },
                "required": [
                  "accountValue",
                  "accountValueUnits",
                  "withdrawable",
                  "marginUsed"
                ]
              },
              "positions": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "coin": {
                      "type": "string"
                    },
                    "size": {
                      "type": "string"
                    },
                    "entryPrice": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "unrealizedPnl": {
                      "type": "string"
                    },
                    "liquidationPrice": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "leverage": {
                      "type": "string"
                    },
                    "marginMode": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "coin",
                    "size",
                    "leverage"
                  ]
                }
              },
              "agent": {
                "type": "object",
                "properties": {
                  "address": {
                    "type": "string"
                  },
                  "approved": {
                    "type": "boolean"
                  },
                  "revoked": {
                    "type": "boolean"
                  },
                  "expiry": {
                    "type": [
                      "number",
                      "null"
                    ]
                  },
                  "daysRemaining": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "warnings": {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                },
                "required": []
              },
              "deposits": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "state": {
                      "enum": [
                        "awaiting_funds",
                        "pending",
                        "settled",
                        "failed",
                        "refunded",
                        "expired",
                        "abandoned"
                      ]
                    }
                  },
                  "required": []
                }
              },
              "approvedMaxBuilderFee": {
                "type": "string"
              },
              "mode": {
                "enum": [
                  "live",
                  "paper"
                ]
              },
              "dataNetwork": {
                "enum": [
                  "mainnet"
                ]
              },
              "paper": {},
              "runner": {
                "type": [
                  "object",
                  "null"
                ]
              }
            },
            "required": [
              "balance",
              "positions",
              "deposits",
              "runner"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## balance

Read account balance

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "offset": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      }
    },
    "required": [
      "offset",
      "limit"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "accountValue": {
                "type": "string"
              },
              "accountValueUnits": {
                "type": "string"
              },
              "withdrawable": {
                "type": "string"
              },
              "marginUsed": {
                "type": "string"
              }
            },
            "required": [
              "accountValue",
              "accountValueUnits",
              "withdrawable",
              "marginUsed"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## positions

Read account positions

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "offset": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      }
    },
    "required": [
      "offset",
      "limit"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "coin": {
                  "type": "string"
                },
                "size": {
                  "type": "string"
                },
                "entryPrice": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "unrealizedPnl": {
                  "type": "string"
                },
                "liquidationPrice": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "leverage": {
                  "type": "string"
                },
                "marginMode": {
                  "type": "string"
                }
              },
              "required": [
                "coin",
                "size",
                "leverage"
              ]
            }
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## orders

Read account orders

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "offset": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      }
    },
    "required": [
      "offset",
      "limit"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "coin": {
                  "type": "string"
                },
                "oid": {
                  "type": "string"
                },
                "sz": {
                  "type": "string"
                },
                "limitPx": {
                  "type": "string"
                },
                "side": {
                  "enum": [
                    "A",
                    "B"
                  ]
                },
                "cloid": {
                  "type": "string"
                }
              },
              "required": [
                "coin",
                "oid",
                "sz",
                "limitPx",
                "side"
              ]
            }
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## deposit

Resume deposit steps or submit a master-wallet signature

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "depositId": {
        "type": "string"
      },
      "stepId": {
        "type": "string"
      },
      "signature": {
        "type": "string"
      },
      "abandon": {
        "default": false,
        "type": "boolean"
      }
    },
    "required": [
      "depositId",
      "abandon"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "depositId": {
                "type": "string"
              },
              "steps": {
                "type": "array",
                "items": {}
              },
              "complete": {
                "type": "boolean"
              },
              "state": {
                "type": "string"
              },
              "reconciled": {
                "type": "boolean"
              }
            },
            "required": []
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## order

Place limit, IOC market or TP/SL order

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "coin": {
        "type": "string"
      },
      "side": {
        "type": "string",
        "enum": [
          "buy",
          "sell"
        ]
      },
      "size": {
        "type": "string"
      },
      "price": {
        "type": "string"
      },
      "type": {
        "default": "limit",
        "type": "string",
        "enum": [
          "limit",
          "market",
          "tp",
          "sl"
        ]
      },
      "tif": {
        "default": "Gtc",
        "type": "string",
        "enum": [
          "Gtc",
          "Ioc",
          "Alo"
        ]
      },
      "reduceOnly": {
        "default": false,
        "type": "boolean"
      },
      "cloid": {
        "type": "string",
        "pattern": "^0x[0-9a-fA-F]{32}$"
      },
      "triggerPrice": {
        "type": "string"
      },
      "slippage": {
        "default": 0.01,
        "type": "number",
        "minimum": 0,
        "maximum": 0.1
      },
      "intent": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      }
    },
    "required": [
      "coin",
      "side",
      "size",
      "type",
      "tif",
      "reduceOnly",
      "slippage"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "result": {},
              "builderFeeRate": {
                "type": "string"
              },
              "builderAddress": {
                "type": "string"
              },
              "cloid": {
                "type": "string"
              },
              "idempotent": {
                "type": "boolean"
              }
            },
            "required": [
              "result",
              "builderFeeRate",
              "builderAddress",
              "cloid"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## cancel

Cancel by oid/cloid, coin or all

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "oid": {
        "type": "integer",
        "exclusiveMinimum": 0,
        "maximum": 9007199254740991
      },
      "oids": {
        "type": "array",
        "items": {
          "type": "integer",
          "exclusiveMinimum": 0,
          "maximum": 9007199254740991
        }
      },
      "cloid": {
        "type": "string"
      },
      "cloids": {
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "coin": {
        "type": "string"
      },
      "all": {
        "default": false,
        "type": "boolean"
      },
      "intent": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      }
    },
    "required": [
      "all"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "cancelled": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              },
              "result": {}
            },
            "required": [
              "cancelled",
              "result"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## modify

Modify price/size of single or batch resting orders

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "oid": {
        "type": "integer",
        "exclusiveMinimum": 0,
        "maximum": 9007199254740991
      },
      "cloid": {
        "type": "string",
        "pattern": "^0x[0-9a-fA-F]{32}$"
      },
      "size": {
        "type": "string"
      },
      "price": {
        "type": "string"
      },
      "modifications": {
        "minItems": 1,
        "maxItems": 100,
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "oid": {
              "type": "integer",
              "exclusiveMinimum": 0,
              "maximum": 9007199254740991
            },
            "cloid": {
              "type": "string",
              "pattern": "^0x[0-9a-fA-F]{32}$"
            },
            "size": {
              "type": "string"
            },
            "price": {
              "type": "string"
            }
          },
          "additionalProperties": false
        }
      },
      "intent": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      }
    },
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "status": {
                "type": "string"
              },
              "response": {}
            },
            "required": [
              "status"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## leverage

Set market leverage and cross/isolated margin mode

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "coin": {
        "type": "string"
      },
      "leverage": {
        "type": "integer",
        "exclusiveMinimum": 0,
        "maximum": 9007199254740991
      },
      "mode": {
        "default": "cross",
        "type": "string",
        "enum": [
          "cross",
          "isolated"
        ]
      },
      "intent": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      }
    },
    "required": [
      "coin",
      "leverage",
      "mode"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "status": {
                "type": "string"
              },
              "response": {}
            },
            "required": [
              "status"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## run

Start persistent signing runner (foreground or detach)

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "detach": {
        "default": false,
        "type": "boolean"
      },
      "daemon": {
        "default": false,
        "type": "boolean"
      },
      "paper": {
        "default": false,
        "type": "boolean"
      }
    },
    "required": [
      "detach",
      "daemon",
      "paper"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "pid": {
                "type": "integer"
              },
              "startedAt": {
                "type": "number"
              },
              "network": {
                "enum": [
                  "mainnet",
                  "testnet"
                ]
              },
              "ready": {
                "type": "boolean"
              },
              "existing": {
                "type": "boolean"
              },
              "paper": {
                "type": "boolean"
              },
              "mode": {
                "enum": [
                  "live",
                  "paper"
                ]
              },
              "status": {
                "type": "string"
              },
              "account": {
                "type": "string"
              },
              "configPath": {
                "type": "string"
              },
              "token": {
                "type": "string"
              }
            },
            "required": [
              "pid",
              "startedAt",
              "network",
              "paper"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## events

Replay or follow JSON-line runner events

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      },
      "allScopes": {
        "default": false,
        "type": "boolean"
      },
      "follow": {
        "default": false,
        "type": "boolean"
      },
      "since": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "types": {
        "default": [],
        "type": "array",
        "items": {
          "type": "string",
          "enum": [
            "fill",
            "order_update",
            "position_change",
            "deposit",
            "error",
            "agent_expiry_warning",
            "runner_state",
            "journal_repaired"
          ]
        }
      }
    },
    "required": [
      "limit",
      "allScopes",
      "follow",
      "since",
      "types"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "seq": {
                  "type": "integer",
                  "minimum": 1
                },
                "eventId": {
                  "type": "string"
                },
                "scope": {
                  "type": "string"
                },
                "timestamp": {
                  "type": "string",
                  "format": "date-time"
                },
                "type": {
                  "enum": [
                    "fill",
                    "order_update",
                    "position_change",
                    "deposit",
                    "error",
                    "agent_expiry_warning",
                    "runner_state",
                    "journal_repaired"
                  ]
                },
                "data": {},
                "mode": {
                  "enum": [
                    "live",
                    "paper"
                  ]
                },
                "paper": {
                  "type": "boolean"
                }
              },
              "required": [
                "seq",
                "timestamp",
                "type",
                "data",
                "mode",
                "paper"
              ]
            }
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## logs

Read/follow redacted JSON-line runner logs

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "follow": {
        "default": false,
        "type": "boolean"
      },
      "level": {
        "type": "string",
        "enum": [
          "debug",
          "info",
          "warn",
          "error"
        ]
      },
      "since": {
        "type": "string",
        "format": "date-time",
        "pattern": "^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))T(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z))$"
      },
      "requestId": {
        "type": "string"
      }
    },
    "required": [
      "follow"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "description": "JSON-line stream of redacted log objects",
            "type": "object"
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## rotate

Approve new agent, hot-swap signer, then revoke old agent

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "signature": {
        "type": "string"
      },
      "revokeSignature": {
        "type": "string"
      },
      "eoaKeyRef": {
        "type": "string",
        "pattern": "^env:[A-Z_][A-Z0-9_]*$|^file:.+"
      },
      "intentId": {
        "type": "string"
      },
      "intent": {
        "type": "string"
      }
    },
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "oldAgent": {
                "type": "string"
              },
              "newAgent": {
                "type": "string"
              },
              "swapped": {
                "type": "boolean"
              },
              "oldRevoked": {
                "type": "boolean"
              },
              "requiresSignature": {
                "type": "boolean"
              },
              "approval": {},
              "approvalExpiresAt": {
                "type": "number"
              },
              "revokeApproval": {},
              "revokeExpiresAt": {
                "type": "number"
              }
            },
            "required": [
              "oldAgent",
              "newAgent",
              "swapped",
              "oldRevoked"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## revoke

Disable local agent and prepare master-signed exchange revocation

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "cancelOrders": {
        "default": false,
        "type": "boolean"
      },
      "signature": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      },
      "intent": {
        "type": "string"
      }
    },
    "required": [
      "cancelOrders"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "agentAddress": {
                "type": "string"
              },
              "locallyRevoked": {
                "type": "boolean"
              },
              "exchangeRevoked": {
                "type": "boolean"
              },
              "requiresSignature": {
                "type": "boolean"
              },
              "approval": {},
              "expiresAt": {
                "type": "number"
              }
            },
            "required": [
              "agentAddress",
              "locallyRevoked",
              "exchangeRevoked",
              "requiresSignature",
              "approval"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## audit

Verify and query the hash-chained trading audit

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "since": {
        "default": 0,
        "type": "integer",
        "minimum": 0,
        "maximum": 9007199254740991
      },
      "limit": {
        "default": 200,
        "type": "integer",
        "minimum": 1,
        "maximum": 1000
      },
      "allScopes": {
        "default": false,
        "type": "boolean"
      },
      "intent": {
        "type": "string"
      },
      "intentId": {
        "type": "string"
      },
      "cloid": {
        "type": "string"
      }
    },
    "required": [
      "since",
      "limit",
      "allScopes"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "seq": {
                  "type": "integer"
                },
                "timestamp": {
                  "type": "string"
                },
                "intentId": {
                  "type": "string"
                },
                "requestId": {
                  "type": "string"
                },
                "cloid": {
                  "type": "string"
                },
                "stage": {
                  "type": "string"
                },
                "data": {},
                "mode": {
                  "enum": [
                    "live",
                    "paper"
                  ]
                },
                "scope": {
                  "type": "string"
                },
                "eventId": {
                  "type": "string"
                },
                "previousHash": {
                  "type": "string"
                },
                "hash": {
                  "type": "string"
                }
              },
              "required": [
                "seq",
                "timestamp",
                "intentId",
                "stage",
                "data",
                "previousHash",
                "hash"
              ]
            }
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## skill

Install packaged version-matched skill for Claude Code or Codex

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "args": {
        "default": [
          "install"
        ],
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "target": {
        "default": "codex",
        "type": "string",
        "enum": [
          "claude",
          "codex"
        ]
      },
      "force": {
        "default": false,
        "type": "boolean"
      }
    },
    "required": [
      "args",
      "target",
      "force"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "target": {
                "enum": [
                  "claude",
                  "codex"
                ]
              },
              "path": {
                "type": "string"
              },
              "version": {
                "type": "string"
              },
              "changed": {
                "type": "boolean"
              }
            },
            "required": [
              "target",
              "path",
              "version",
              "changed"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## market

Discover market asset, precision, leverage ceiling and current mid

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "coin": {
        "type": "string"
      }
    },
    "required": [
      "coin"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "coin": {
                "type": "string"
              },
              "asset": {
                "type": "string"
              },
              "szDecimals": {
                "type": "string"
              },
              "maxLeverage": {
                "type": "string"
              },
              "mid": {
                "type": "string"
              }
            },
            "required": [
              "coin",
              "asset",
              "szDecimals",
              "maxLeverage",
              "mid"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

## paper

Reset or summarize the local paper trading account

```json
{
  "input": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "args": {
        "default": [],
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "yes": {
        "default": false,
        "type": "boolean"
      },
      "balance": {
        "type": "number",
        "exclusiveMinimum": 0
      }
    },
    "required": [
      "args",
      "yes"
    ],
    "additionalProperties": false
  },
  "output": {
    "oneOf": [
      {
        "type": "object",
        "required": [
          "ok",
          "data",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": true
          },
          "data": {
            "type": "object",
            "properties": {
              "paper": {
                "type": "boolean"
              },
              "mode": {
                "enum": [
                  "paper"
                ]
              },
              "dataNetwork": {
                "enum": [
                  "mainnet"
                ]
              },
              "startingBalance": {
                "type": "string"
              },
              "balance": {
                "type": "string"
              },
              "equity": {
                "type": "string"
              },
              "netPnl": {
                "type": "string"
              },
              "realizedPnl": {
                "type": "string"
              },
              "unrealizedPnl": {
                "type": "string"
              },
              "feesPaid": {
                "type": "string"
              },
              "fundingPaid": {
                "type": "string"
              },
              "trades": {
                "type": "integer"
              },
              "liquidations": {
                "type": "integer"
              },
              "openOrders": {
                "type": "integer"
              },
              "positions": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "coin": {
                      "type": "string"
                    },
                    "size": {
                      "type": "string"
                    },
                    "entryPrice": {
                      "type": "string"
                    },
                    "markPrice": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "unrealizedPnl": {
                      "type": "string"
                    },
                    "liquidationPrice": {
                      "type": [
                        "string",
                        "null"
                      ]
                    },
                    "leverage": {
                      "type": "string"
                    },
                    "marginMode": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "coin",
                    "size"
                  ]
                }
              },
              "reset": {
                "type": "boolean"
              }
            },
            "required": [
              "paper",
              "mode"
            ]
          },
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      },
      {
        "type": "object",
        "required": [
          "ok",
          "code",
          "message",
          "retryable",
          "details",
          "mode",
          "paper"
        ],
        "properties": {
          "ok": {
            "const": false
          },
          "code": {
            "enum": [
              "INSUFFICIENT_MARGIN",
              "POLICY_REJECTED",
              "AGENT_EXPIRED",
              "AGENT_NOT_APPROVED",
              "DEPOSIT_PENDING",
              "NONCE_COLLISION",
              "RATE_LIMIT",
              "INVALID_SIZE",
              "INVALID_PRICE",
              "UNKNOWN_MARKET",
              "ORDER_NOT_FOUND",
              "RUNNER_NOT_RUNNING",
              "CONFIG_INVALID",
              "NETWORK_ERROR",
              "UPSTREAM_ERROR",
              "INTERNAL"
            ]
          },
          "message": {
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          },
          "details": {},
          "mode": {
            "enum": [
              "live",
              "paper"
            ]
          },
          "paper": {
            "type": "boolean"
          }
        }
      }
    ]
  }
}
```

