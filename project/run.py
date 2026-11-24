"""Local entry point; run with a configured Python interpreter."""

from taces import create_app


app = create_app()

if __name__ == "__main__":
    app.run(host=app.config["HOST"], port=app.config["PORT"], debug=False)
