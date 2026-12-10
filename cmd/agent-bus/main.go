package main

import (
	"context"
	"os"

	"github.com/ryanhelms/agent-bus/internal/cli"
	"github.com/ryanhelms/agent-bus/internal/service"
)

func main() {
	os.Exit(cli.Run(context.Background(), os.Args[1:], cli.Runtime{
		ServiceHandler: service.CLIHandler,
	}))
}
